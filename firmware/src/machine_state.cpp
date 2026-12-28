#include "machine_state.h"

#include "print_job.h"
#include "printer_link.h"
#include "printer_state.h"

static const uint32_t QUERY_INTERVAL_MS = 10000;
static const int MAX_QUERIES = 3;  // other firmwares may never answer

// Single values, written by the loop and web tasks; negative = unknown.
static volatile float s_feedrate = 0;      // mm/min of the last F, for moves without one
static volatile float s_printSpeed = -1;   // mm/s of the last move that laid plastic
static volatile float s_accel = -1;        // mm/s^2 while printing
static volatile int s_fan = -1;            // 0-255
static volatile int s_factor = -1;         // percent
static volatile int s_queries = 0;
static uint32_t s_queryMs = 0;
static const char *s_link = "";

// Value after `letter` in a command such as "G1 X5 E.2 F1800" or "G1X5E.2F1800".
static bool param(const char *cmd, char letter, float &out) {
  if (!*cmd) return false;
  for (const char *p = cmd + 1; *p && *p != ';'; p++) {
    if (toupper((unsigned char)*p) != letter) continue;
    // Copied first: strtof alone would read "F900E2" as an exponent.
    char num[16];
    const size_t len = strspn(p + 1, "+-.0123456789");
    if (!len || len >= sizeof(num)) return false;
    memcpy(num, p + 1, len);
    num[len] = '\0';
    out = strtof(num, nullptr);
    return true;
  }
  return false;
}

static void forget() {
  s_printSpeed = s_accel = -1;
  s_fan = s_factor = -1;
  s_queries = 0;
}

void machineStateHandleSent(const char *cmd) {
  const char type = toupper((unsigned char)cmd[0]);
  if (type != 'G' && type != 'M') return;
  char *end;
  const long code = strtol(cmd + 1, &end, 10);
  if (end == cmd + 1 || *end == '.') return;
  float v;

  if (type == 'G') {
    if (code < 0 || code > 3) return;
    if (param(cmd, 'F', v) && v > 0) s_feedrate = v;
    if (s_feedrate > 0 && param(cmd, 'E', v) && (param(cmd, 'X', v) || param(cmd, 'Y', v))) {
      s_printSpeed = s_feedrate / 60;
    }
    return;
  }
  switch (code) {
    case 106:
    case 107:
      if (param(cmd, 'P', v) && v != 0) return;  // another fan
      if (code == 107) s_fan = 0;
      else s_fan = param(cmd, 'S', v) ? constrain((int)v, 0, 255) : 255;
      break;
    case 204:
      if (param(cmd, 'P', v) || param(cmd, 'S', v)) s_accel = v;
      break;
    case 220:
      if (param(cmd, 'S', v)) s_factor = (int)v;
      break;
    case 501:
    case 502:
      s_accel = -1;  // ask again
      s_queries = 0;
      break;
  }
}

void machineStateHandleLine(const String &line) {
  if (line == "start") {  // Marlin's first word after a restart
    forget();
    s_fan = 0;
    return;
  }
  int at = line.indexOf("M204 P");
  if (at >= 0) s_accel = strtof(line.c_str() + at + 6, nullptr);
  if (line.startsWith("FR:")) s_factor = atoi(line.c_str() + 3);
}

void machineStateTick() {
  if (printJobActive()) return;  // replies would upset the print's ack pacing
  const char *link = printerLinkActive();
  if (strcmp(link, s_link)) {
    s_link = link;
    forget();
  }
  if ((s_accel >= 0 && s_factor >= 0) || s_queries >= MAX_QUERIES || !printerStateTemperaturesValid()) return;
  if (s_queries && millis() - s_queryMs < QUERY_INTERVAL_MS) return;
  s_queryMs = millis();
  s_queries = s_queries + 1;
  printerLinkSend("M204");
  printerLinkSend("M220");
}

void machineStateJobStarted() { s_printSpeed = -1; }

void machineStateStatus(JsonObject out) {
  const float factor = s_factor > 0 ? s_factor / 100.0f : 1;
  if (printJobActive() && s_printSpeed > 0) out["speed"] = roundf(s_printSpeed * factor * 10) / 10;
  if (s_accel >= 0) out["accel"] = roundf(s_accel);
  if (s_fan >= 0) out["fan"] = (int)roundf(s_fan * 100 / 255.0f);
  if (s_factor > 0) out["factor"] = (int)s_factor;
}
