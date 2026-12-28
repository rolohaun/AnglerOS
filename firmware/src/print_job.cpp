#include "print_job.h"
#include "gcode_store.h"
#include "machine_state.h"
#include "printer_link.h"
#include "updater.h"
#include "z_offset.h"

#include <atomic>
#include <mutex>

enum class JobState { Idle, Printing, Paused, Done, Cancelled, Error };

// Web requests control and read the job from the AsyncTCP task while loop()
// streams it, so everything below except s_state is guarded by s_mutex.
static std::mutex s_mutex;
using Lock = std::lock_guard<std::mutex>;

static std::atomic<JobState> s_state{JobState::Idle};
static File s_file;
static String s_name;
static const size_t MAX_COMMAND = 200;  // longer lines are skipped
static char s_currentCommand[MAX_COMMAND + 1] = "";
static uint64_t s_total = 0, s_read = 0;
static uint32_t s_startMs = 0, s_endMs = 0;

// ok-window of 1: how many sent commands still await an "ok".
static int s_pending = 0;
static uint32_t s_lastRxMs = 0;

// Trips only when the printer goes completely silent. Temperature reports keep
// coming even if an "ok" was lost, so that case is handled by checkIn() instead.
static const uint32_t STALL_TIMEOUT_MS = 5UL * 60UL * 1000UL;

// One lost command or "ok" would leave the job waiting forever. A printer that is
// working on a command says "busy" every 2 s, so after a few seconds without
// either, ask it to echo a marker. It runs commands in order: once the marker
// comes back, everything sent before it has been dealt with.
static const char CHECK_MARKER[] = "AnglerOS-check-";
static const uint32_t CHECK_FIRST_MS = 5000, CHECK_MAX_MS = 80000;
static uint32_t s_sent = 0;        // commands sent since boot; numbers the markers
static uint32_t s_progressMs = 0;  // last command, "ok", "busy" or check
static uint32_t s_checkMs = CHECK_FIRST_MS;  // doubles, so checks can't pile up
static uint32_t s_recovered = 0;   // lost replies recovered from in this job

// Read-ahead block, so scanning a line costs a memory read per byte rather than
// a trip through the filesystem layers.
static uint8_t s_block[4096];
static size_t s_blockLen = 0, s_blockPos = 0;

static int nextByte() {
  if (s_blockPos == s_blockLen) {
    s_blockLen = s_file.read(s_block, sizeof(s_block));
    s_blockPos = 0;
    if (!s_blockLen) return -1;
  }
  s_read++;
  return s_block[s_blockPos++];
}

// Read one line into `out` with comments and surrounding whitespace removed.
// Returns false at end of file; `len` is 0 for a line with nothing to send.
static bool readCommand(char *out, size_t &len) {
  bool any = false, comment = false, tooLong = false;
  size_t n = 0, end = 0;  // end = length up to the last non-space character
  int c;
  while ((c = nextByte()) >= 0) {
    any = true;
    if (c == '\n') break;
    if (c == ';') comment = true;
    if (comment || tooLong) continue;
    const bool space = isspace(c);
    if (space && !n) continue;  // leading whitespace
    if (n == MAX_COMMAND) {
      tooLong = !space;
      continue;
    }
    out[n++] = (char)c;
    if (!space) end = n;
  }
  len = tooLong ? 0 : end;
  out[len] = '\0';
  return any;
}

static bool isActive(JobState s) { return s == JobState::Printing || s == JobState::Paused; }

static void noteProgress() {
  s_progressMs = millis();
  s_checkMs = CHECK_FIRST_MS;
}

static void sendCmd(const char *cmd) {
  printerLinkSend(cmd);
  s_sent++;
  s_pending++;
  s_lastRxMs = millis();
  noteProgress();
}

static void checkIn() {
  char cmd[40];
  s_sent++;
  s_pending++;
  snprintf(cmd, sizeof(cmd), "M118 %s%lu", CHECK_MARKER, (unsigned long)s_sent);
  printerLinkSend(cmd);
  s_progressMs = millis();
  s_checkMs = min(s_checkMs * 2, CHECK_MAX_MS);
}

// The marker is back: only its own "ok" and those of later commands are due.
static void handleMarker(uint32_t number) {
  if (!number || number > s_sent) return;
  const int due = (int)(s_sent - number) + 1;
  if (s_pending > due) {
    s_recovered++;
    Serial.println("[print] a reply from the printer was lost; carrying on");
  }
  s_pending = due;
  noteProgress();
}

bool printJobInject(const char *cmd) {
  Lock lock(s_mutex);
  if (!isActive(s_state)) return false;
  sendCmd(cmd);
  return true;
}

bool printJobStart(const String &name) {
  if (printJobActive() || updaterInstalling()) return false;
  File f = gcodeOpen(name);
  if (!f || f.isDirectory()) return false;

  Lock lock(s_mutex);
  if (isActive(s_state)) return false;
  s_file = f;
  s_name = gcodeSanitizeName(name);
  s_total = f.size();
  s_read = 0;
  s_blockLen = s_blockPos = 0;
  s_currentCommand[0] = '\0';
  s_pending = 0;
  s_recovered = 0;
  s_startMs = millis();
  s_endMs = 0;
  s_state = JobState::Printing;
  machineStateJobStarted();

  // Switch Marlin to auto temperature reports for the duration of the job:
  // the firmware stops polling M105 while printing so stray "ok" replies can't
  // corrupt the ack pacing.
  sendCmd("M155 S5");
  return true;
}

void printJobPause() {
  Lock lock(s_mutex);
  if (s_state == JobState::Printing) s_state = JobState::Paused;
}

void printJobResume() {
  Lock lock(s_mutex);
  if (s_state == JobState::Paused) {
    s_lastRxMs = millis();
    s_state = JobState::Printing;
  }
}

static void finish(JobState end) {
  if (s_file) s_file.close();
  s_state = end;
  s_endMs = millis();
  s_pending = 0;
  s_currentCommand[0] = '\0';
}

// Break any blocking wait, then make the machine safe.
static void sendSafeStop() {
  printerLinkSend("M108");
  printerLinkSend("M104 S0");
  printerLinkSend("M140 S0");
  printerLinkSend("M107");
  printerLinkSend("M155 S0");
}

void printJobCancel() {
  Lock lock(s_mutex);
  if (!isActive(s_state)) return;
  finish(JobState::Cancelled);
  sendSafeStop();
}

void printJobHandlePrinterLine(const String &line) {
  Lock lock(s_mutex);
  if (!isActive(s_state)) return;
  s_lastRxMs = millis();  // any traffic proves the printer is alive
  if (line.startsWith("ok")) {
    if (s_pending > 0) s_pending--;
    noteProgress();
    return;
  }
  const int at = line.indexOf(CHECK_MARKER);
  if (at >= 0) {
    handleMarker(strtoul(line.c_str() + at + sizeof(CHECK_MARKER) - 1, nullptr, 10));
  } else if (line.indexOf("busy:") >= 0) {
    noteProgress();
  }
}

void printJobPump() {
  if (s_state != JobState::Printing) return;  // cheap check for the idle case
  Lock lock(s_mutex);
  if (s_state != JobState::Printing) return;

  if (s_pending > 0) {
    if (millis() - s_lastRxMs > STALL_TIMEOUT_MS) {
      finish(JobState::Error);
      sendSafeStop();  // it may still hear us
      Serial.println("[print] no response from printer; job stopped");
    } else if (millis() - s_progressMs > s_checkMs) {
      checkIn();
    }
    return;
  }

  // Acked and ready: read the next meaningful line (bounded comment skip so a
  // large header block can't stall the loop task).
  for (int guard = 0; guard < 200; guard++) {
    size_t len;
    if (!readCommand(s_currentCommand, len)) {
      if (s_read < s_total) {
        // The card failed or was pulled mid-print: the file's own end G-code
        // will never run, so don't leave the heaters on.
        finish(JobState::Error);
        sendSafeStop();
        Serial.println("[print] could not read the file; job stopped");
        return;
      }
      finish(JobState::Done);
      printerLinkSend("M155 S0");
      Serial.printf("[print] done: %s\n", s_name.c_str());
      return;
    }
    if (!len) continue;
    String first;
    if (zOffsetBeforeCommand(s_currentCommand, first)) sendCmd(first.c_str());
    sendCmd(s_currentCommand);
    return;
  }
}

const char *printJobState() {
  switch (s_state) {
    case JobState::Printing: return "printing";
    case JobState::Paused: return "paused";
    case JobState::Done: return "done";
    case JobState::Cancelled: return "cancelled";
    case JobState::Error: return "error";
    default: return "idle";
  }
}

bool printJobActive() { return isActive(s_state); }

String printJobFile() {
  Lock lock(s_mutex);
  return s_name;
}

String printJobCurrentCommand() {
  Lock lock(s_mutex);
  return s_currentCommand;
}

uint8_t printJobProgress() {
  Lock lock(s_mutex);
  if (!s_total) return 0;
  uint64_t pct = (s_read * 100) / s_total;
  return (uint8_t)min(pct, (uint64_t)100);
}

uint32_t printJobElapsedSec() {
  Lock lock(s_mutex);
  if (!s_startMs) return 0;
  uint32_t end = isActive(s_state) ? millis() : (s_endMs ? s_endMs : millis());
  return (end - s_startMs) / 1000;
}

uint32_t printJobRecovered() {
  Lock lock(s_mutex);
  return s_recovered;
}

uint64_t printJobBytesSent() {
  Lock lock(s_mutex);
  return s_read;
}

uint64_t printJobBytesTotal() {
  Lock lock(s_mutex);
  return s_total;
}
