// What the 160x80 screen shows, separate from the panel driver so it can be
// drawn on any Adafruit_GFX canvas.
#pragma once
#include <Adafruit_GFX.h>

static const int16_t SCREEN_WIDTH = 160;
static const int16_t SCREEN_HEIGHT = 80;

struct ScreenData {
  char ip[16] = "";
  char file[64] = "";
  char status[16] = "";    // e.g. "READY", "PAUSED"
  char corner[12] = "";    // top right: link when idle, elapsed time in a job
  bool alert = false;      // draw the status in the warning color
  bool tempsValid = false;
  bool hasBed = false;
  bool showJob = false;
  bool showIp = true;      // bottom text: address, or the file name
  int16_t hotend = 0, hotendTarget = 0, bed = 0, bedTarget = 0;
  int16_t progress = 0;    // 0-100, drawn when showJob
};

// Draw everything shifted up by `top`, so a short canvas can render one band.
void drawScreen(Adafruit_GFX &g, int16_t top, const ScreenData &d);
