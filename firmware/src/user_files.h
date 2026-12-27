// Settings, macros and the printer config. They live on LittleFS and are
// copied to /angleros on the SD card, so either one can restore the other.
// Wi-Fi credentials are deliberately not among them.
#pragma once
#include <Arduino.h>

void userFilesBegin();  // call after storageBegin()

// Copy one LittleFS file (such as "/macros.json") to the card, if there is one.
void userFileBackup(const char *path);
