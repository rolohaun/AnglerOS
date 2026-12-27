// Async web server: serves the SPA from LittleFS, the JSON API (status, files,
// print control, settings, Wi-Fi setup), and the /ws printer console bridge.
#pragma once
#include <Arduino.h>

void webServerBegin(const char *fwVersion);

// Call from loop(): periodic WebSocket housekeeping.
void webServerTick();

// True after a successful Wi-Fi provisioning POST, signalling main to reboot.
bool webServerPendingRestart();
