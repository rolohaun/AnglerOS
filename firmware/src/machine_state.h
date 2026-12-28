#pragma once

#include <Arduino.h>
#include <ArduinoJson.h>

// Speed, acceleration and fan for the dashboard. Marlin doesn't report most of
// these while it prints, so they are read from the commands sent to it.
void machineStateHandleSent(const char *cmd);
void machineStateHandleLine(const String &line);

// Call from loop(): asks an idle printer for what it can report.
void machineStateTick();
void machineStateJobStarted();

// Leaves out whatever isn't known.
void machineStateStatus(JsonObject out);
