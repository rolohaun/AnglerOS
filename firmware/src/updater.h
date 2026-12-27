// Firmware updates from GitHub Pages. The build workflow publishes update.json
// and the app image next to the browser installer; the image goes into the
// spare app slot, and the bootloader returns to the old one if it won't start.
#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>

void updaterTick();  // call from loop()

// Both return nullptr once started, or why they couldn't.
const char *updaterCheck();
const char *updaterInstall();

bool updaterInstalling();
int updaterProgress();        // 0-100 while installing
bool updaterPendingRestart();  // installed; loop() should reboot
void updaterStatus(JsonObject out);
