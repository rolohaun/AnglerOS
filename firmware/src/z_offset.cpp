#include "z_offset.h"

#include <mutex>

#include "print_job.h"
#include "printer_link.h"
#include "printer_state.h"

// Where the printer keeps its homing height. Deltas use the build height
// (M665 H); other machines use the Z home offset (M206 Z). Both work the same
// way round: a larger value puts Z0 lower.
enum class Store { Unknown, DeltaHeight, HomeOffset };

static const float MAX_STEP = 0.2f;   // per press
static const float MAX_TOTAL = 2.0f;  // unsaved, either way
static const uint32_t QUERY_INTERVAL_MS = 10000;
static const uint32_t SAVE_TIMEOUT_MS = 10000;

// Web requests adjust while loop() handles printer lines. Never call into
// print_job while holding this: it takes its own lock first, then this one.
static std::mutex s_mutex;
using Lock = std::lock_guard<std::mutex>;

static Store s_store = Store::Unknown;
static float s_saved = 0;        // height stored in the printer
static float s_adjust = 0;       // unsaved change; negative = nozzle lower
static bool s_live = true;       // printer supports M290
static bool s_foldNeeded = false;  // printer's height doesn't include s_adjust
static uint32_t s_saveMs = 0;    // when a save was sent; 0 = none in progress
static bool s_saveFailed = false;
static uint32_t s_queryMs = 0;
static uint32_t s_consoleMs = 0;  // last console command that changed a height
static const char *s_link = "";

static String heightCommand() {
  return String(s_store == Store::DeltaHeight ? "M665 H" : "M206 Z") +
         String(s_saved - s_adjust, 2);
}

const char *zOffsetAdjust(float mm) {
  if (!isfinite(mm) || mm == 0 || fabsf(mm) > MAX_STEP + 0.0001f) return "invalid step";
  mm = roundf(mm * 100) / 100;  // Marlin reports heights to 0.01 mm
  if (mm == 0) return "invalid step";
  bool live;
  {
    Lock lock(s_mutex);
    if (s_store == Store::Unknown) return "the printer has not reported its height yet";
    if (s_saveMs) return "still saving";
    if (fabsf(s_adjust + mm) > MAX_TOTAL + 0.0001f) return "limit reached: save or go back";
    s_adjust = roundf((s_adjust + mm) * 100) / 100;
    s_foldNeeded = true;
    s_saveFailed = false;
    live = s_live;
  }
  if (live) {
    const String cmd = "M290 Z" + String(mm, 3);
    if (!printJobInject(cmd.c_str())) printerLinkSend(cmd);
  }
  return nullptr;
}

const char *zOffsetSave() {
  // M500 pauses the motors, and would store limits set by the running file.
  if (printJobActive()) return "save after the print finishes";
  Lock lock(s_mutex);
  if (s_store == Store::Unknown) return "the printer has not reported its height yet";
  if (s_saveMs) return "still saving";
  if (s_adjust == 0) return "nothing to save";
  // Reload first, so speed or acceleration limits left behind by a print
  // aren't stored along with the offset.
  printerLinkSend("M501");
  printerLinkSend(heightCommand());
  printerLinkSend("M500");
  s_foldNeeded = false;
  s_saveFailed = false;
  s_saveMs = millis() | 1;
  return nullptr;
}

void zOffsetStatus(JsonObject out) {
  Lock lock(s_mutex);
  out["ready"] = s_store != Store::Unknown;
  out["live"] = s_live;
  out["adjust"] = s_adjust;
  out["saving"] = s_saveMs != 0;
  out["save_failed"] = s_saveFailed;
}

void zOffsetTick() {
  if (printJobActive()) return;  // replies would upset the print's ack pacing
  Lock lock(s_mutex);

  if (s_saveMs && millis() - s_saveMs > SAVE_TIMEOUT_MS) {
    s_saveMs = 0;
    s_saveFailed = true;
    s_foldNeeded = true;
  }

  // A different or restarted printer: read its height again.
  const char *link = printerLinkActive();
  if (strcmp(link, s_link)) {
    s_link = link;
    s_store = Store::Unknown;
    s_queryMs = 0;
    // Its height may or may not include an unsaved change, or it may be a
    // different printer, so start over from what it reports.
    s_adjust = 0;
    s_foldNeeded = false;
    s_saveMs = 0;
  }

  if (s_store != Store::Unknown || !printerStateTemperaturesValid()) return;
  if (s_queryMs && millis() - s_queryMs < QUERY_INTERVAL_MS) return;
  // Let a burst of settings finish, so an answer can't come from the middle of it.
  if (s_consoleMs && millis() - s_consoleMs < 1500) return;
  s_queryMs = millis() | 1;
  s_live = true;  // until the printer says it doesn't know M290
  printerLinkSend("M290 R");
  printerLinkSend("M665");
  printerLinkSend("M206");
}

// Value after `axis` in a settings report such as "M665 L75.00 R40.83 H87.44".
static bool reportValue(const String &line, const char *cmd, const char *axis, float &out) {
  const int at = line.indexOf(cmd);
  if (at < 0 || line.indexOf("Unknown") >= 0) return false;
  const int v = line.indexOf(axis, at);
  if (v < 0) return false;
  out = strtof(line.c_str() + v + strlen(axis), nullptr);
  return true;
}

void zOffsetHandleLine(const String &line) {
  if (line.startsWith("ok")) return;  // by far the most common line
  Lock lock(s_mutex);

  if (line.indexOf("Unknown command") >= 0 && line.indexOf("M290") >= 0) {
    s_live = false;
    return;
  }

  if (s_saveMs && line.indexOf("Settings Stored") >= 0) {
    s_saved -= s_adjust;
    s_adjust = 0;
    s_saveMs = 0;
    return;
  }

  // Only trust a report we asked for: later ones may include s_adjust.
  if (s_store != Store::Unknown || !s_queryMs) return;
  float value;
  if (reportValue(line, "M665", " H", value)) {
    s_store = Store::DeltaHeight;
    s_saved = value;
  } else if (reportValue(line, "M206", " Z", value)) {
    s_store = Store::HomeOffset;
    s_saved = value;
  }
}

void zOffsetConsoleCommand(const char *line) {
  static const char *heights[] = {"M665", "M206", "M428", "M501", "M502"};
  for (const char *cmd : heights) {
    if (strncasecmp(line, cmd, 4) || isdigit(line[4])) continue;
    // Without a new height it only reads or changes something else.
    if (!strcmp(cmd, "M665") && !strpbrk(line + 4, "Hh")) continue;
    if (!strcmp(cmd, "M206") && !strpbrk(line + 4, "Zz")) continue;
    Lock lock(s_mutex);
    s_store = Store::Unknown;
    s_adjust = 0;
    s_foldNeeded = false;
    s_queryMs = 0;
    s_consoleMs = millis() | 1;
  }
}

bool zOffsetBeforeCommand(const char *line, String &cmd) {
  if (strncasecmp(line, "G28", 3) || isdigit(line[3])) return false;
  Lock lock(s_mutex);
  if (!s_foldNeeded || s_store == Store::Unknown) return false;
  cmd = heightCommand();
  s_foldNeeded = false;
  return true;
}
