// Z offset fine-tuning ("babystepping") from the dashboard.
//
// Each adjustment moves the nozzle right away with M290. Marlin forgets that
// on the next G28, so the total is also folded into the printer's homing
// height before any G28 goes out, and Save stores that height with M500.
#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>

// Negative lowers the nozzle. Returns nullptr, or why it wasn't accepted.
const char *zOffsetAdjust(float mm);
const char *zOffsetSave();

void zOffsetStatus(JsonObject out);

// Call from loop(): asks a newly connected printer for its current height.
void zOffsetTick();
void zOffsetHandleLine(const String &line);

// Someone typed a command that may change the height: read it again.
void zOffsetConsoleCommand(const char *line);

// If `line` homes the printer and there is an adjustment it doesn't know about
// yet, puts the command that must be sent first in `cmd` and returns true.
bool zOffsetBeforeCommand(const char *line, String &cmd);
