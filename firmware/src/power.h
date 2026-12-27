// Cool running: rest the Wi-Fi radio, slow the processor and dim the screen
// whenever nobody is using the web interface. Prints don't need Wi-Fi (they
// stream from storage), so they keep their speed.
#pragma once
#include <Arduino.h>

void powerBegin();  // call once Wi-Fi is set up
void powerTick();   // call from loop()

// Someone is using the dongle: be fast for a while. Safe from any task.
void powerNoteActivity();

bool powerCool();
void powerSetCool(bool on);  // remembered across restarts

float powerChipTemp();    // degrees C inside the ESP32, NAN until first read
bool powerWifiResting();
