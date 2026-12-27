#include "screen_layout.h"

#include <Fonts/FreeSansBold12pt7b.h>
#include <Fonts/FreeSansBold18pt7b.h>
#include <Fonts/FreeSansBold9pt7b.h>
#include <stdio.h>
#include <string.h>

static const uint16_t BLACK = 0x0000, WHITE = 0xFFFF, GREEN = 0x3E8D, AMBER = 0xFDA8,
                      BLUE = 0x6DDF, MUTED = 0x9CF3, TRACK = 0x2945;

static int16_t textWidth(Adafruit_GFX &g, const char *s, const GFXfont *font) {
  g.setFont(font);
  int16_t x, y;
  uint16_t w, h;
  g.getTextBounds(s, 0, 40, &x, &y, &w, &h);
  return x + w;
}

// Draws at baseline `y`; returns the x just after the text.
static int16_t text(Adafruit_GFX &g, int16_t x, int16_t y, const char *s,
                    const GFXfont *font, uint16_t color) {
  g.setFont(font);
  g.setTextColor(color);
  g.setCursor(x, y);
  g.print(s);
  return g.getCursorX();
}

static void textRight(Adafruit_GFX &g, int16_t y, const char *s, const GFXfont *font,
                      uint16_t color) {
  text(g, SCREEN_WIDTH - 3 - textWidth(g, s, font), y, s, font, color);
}

// Shorten with ".." until it fits the screen.
static void textFit(Adafruit_GFX &g, int16_t y, const char *s, const GFXfont *font,
                    uint16_t color) {
  char buf[64];
  snprintf(buf, sizeof(buf), "%s", s);
  size_t n = strlen(buf);
  while (n > 3 && textWidth(g, buf, font) > SCREEN_WIDTH - 5) {
    buf[--n] = '\0';
    buf[n - 1] = buf[n - 2] = '.';
  }
  text(g, 2, y, buf, font, color);
}

// "205" plus a drawn degree ring (the fonts have no degree sign).
static int16_t temperature(Adafruit_GFX &g, int16_t x, int16_t y, int16_t value,
                       const GFXfont *font, int16_t capHeight, uint16_t color) {
  char buf[8];
  snprintf(buf, sizeof(buf), "%d", value);
  x = text(g, x, y, buf, font, color);
  const int16_t r = capHeight > 20 ? 4 : 3;
  g.drawCircle(x + r + 1, y - capHeight + r, r, color);
  g.drawCircle(x + r + 1, y - capHeight + r, r - 1, color);
  return x + 2 * r + 4;
}

static void target(Adafruit_GFX &g, int16_t x, int16_t y, int16_t value) {
  char buf[8];
  snprintf(buf, sizeof(buf), "/%d", value);
  text(g, x, y, buf, &FreeSansBold9pt7b, MUTED);
}

static void temperatures(Adafruit_GFX &g, int16_t y, const ScreenData &d) {
  const uint16_t hot = d.hotendTarget > 0 ? AMBER : WHITE;
  if (d.hasBed) {
    // Nozzle left, bed right. Targets don't fit beside two readings; the color
    // shows which heaters are on.
    text(g, 2, y, "N", &FreeSansBold9pt7b, MUTED);
    temperature(g, 18, y, d.hotend, &FreeSansBold12pt7b, 17, hot);
    text(g, 86, y, "B", &FreeSansBold9pt7b, MUTED);
    temperature(g, 102, y, d.bed, &FreeSansBold12pt7b, 17, d.bedTarget > 0 ? BLUE : WHITE);
    return;
  }
  const bool big = !d.showJob;
  int16_t x = big ? temperature(g, 2, y, d.hotend, &FreeSansBold18pt7b, 25, hot)
                  : temperature(g, 2, y, d.hotend, &FreeSansBold12pt7b, 17, hot);
  if (d.hotendTarget > 0) target(g, x + 3, y, d.hotendTarget);
  else if (big) text(g, x + 5, y, "nozzle", &FreeSansBold9pt7b, MUTED);
}

void drawScreen(Adafruit_GFX &g, int16_t top, const ScreenData &d) {
  g.setTextWrap(false);
  g.setTextSize(1);
  g.fillScreen(BLACK);

  const uint16_t statusColor = d.alert ? AMBER : GREEN;
  if (d.showJob) {
    char pct[8];
    snprintf(pct, sizeof(pct), "%d%%", d.progress);
    text(g, 2, 18 - top, pct, &FreeSansBold12pt7b, statusColor);
    // Printing needs no label; anything else takes the clock's place.
    if (d.status[0]) textRight(g, 16 - top, d.status, &FreeSansBold9pt7b, statusColor);
    else textRight(g, 16 - top, d.corner, &FreeSansBold9pt7b, WHITE);
    if (d.tempsValid) temperatures(g, 41 - top, d);
    textFit(g, 61 - top, d.showIp ? d.ip : d.file, &FreeSansBold9pt7b, WHITE);
    g.fillRoundRect(2, 69 - top, SCREEN_WIDTH - 4, 10, 4, TRACK);
    const int16_t fill = (SCREEN_WIDTH - 4) * d.progress / 100;
    if (fill >= 8) g.fillRoundRect(2, 69 - top, fill, 10, 4, statusColor);
    return;
  }

  text(g, 2, 15 - top, d.status, &FreeSansBold9pt7b, statusColor);
  textRight(g, 15 - top, d.corner, &FreeSansBold9pt7b, MUTED);
  if (d.tempsValid) temperatures(g, (d.hasBed ? 45 : 49) - top, d);
  else if (d.alert) text(g, 2, 42 - top, "Address:", &FreeSansBold9pt7b, MUTED);
  const bool roomy = textWidth(g, d.ip, &FreeSansBold12pt7b) <= SCREEN_WIDTH - 4;
  textFit(g, 76 - top, d.ip, roomy ? &FreeSansBold12pt7b : &FreeSansBold9pt7b, WHITE);
}
