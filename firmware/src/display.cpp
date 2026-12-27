#include "display.h"

#include <SPI.h>
#include <WiFi.h>

#include "print_job.h"
#include "printer_link.h"
#include "printer_state.h"
#include "screen_layout.h"
#include "updater.h"

static const int8_t TFT_MOSI = 3;
static const int8_t TFT_SCLK = 5;
static const int8_t TFT_CS = 4;
static const int8_t TFT_DC = 2;
static const int8_t TFT_RST = 1;
static const int8_t TFT_BACKLIGHT = 38;
static const uint8_t BACKLIGHT_CHANNEL = 0;

static const uint32_t TFT_SPI_HZ = 40000000;
static const uint8_t TFT_X_GAP = 1;
static const uint8_t TFT_Y_GAP = 26;

// Drawn in bands through one small canvas (6.4KB instead of 25KB for a full
// frame), and only when something on it changed.
static const int16_t BAND_HEIGHT = 20;
static GFXcanvas16 s_band(SCREEN_WIDTH, BAND_HEIGHT);
static ScreenData s_shown;
static bool s_ready = false;
static uint32_t s_lastRefreshMs = 0;

static void panelCommand(uint8_t command, const uint8_t *data = nullptr,
                         size_t length = 0) {
  SPI.beginTransaction(SPISettings(TFT_SPI_HZ, MSBFIRST, SPI_MODE0));
  digitalWrite(TFT_CS, LOW);
  digitalWrite(TFT_DC, LOW);
  SPI.write(command);
  if (length) {
    digitalWrite(TFT_DC, HIGH);
    SPI.writeBytes(data, length);
  }
  digitalWrite(TFT_CS, HIGH);
  SPI.endTransaction();
}

static void panelInit() {
  // T-Dongle-S3 ST7735 sequence from LILYGO's board support package.
  // This panel's power and gamma setup differs from generic 160x80 modules.
  static const uint8_t frameRate[] = {0x05, 0x3A, 0x3A};
  static const uint8_t partialFrameRate[] = {0x05, 0x3A, 0x3A,
                                              0x05, 0x3A, 0x3A};
  static const uint8_t power1[] = {0x62, 0x02, 0x04};
  static const uint8_t power3[] = {0x0D, 0x00};
  static const uint8_t power4[] = {0x8D, 0x6A};
  static const uint8_t power5[] = {0x8D, 0xEE};
  static const uint8_t gammaPositive[] = {
      0x10, 0x0E, 0x02, 0x03, 0x0E, 0x07, 0x02, 0x07,
      0x0A, 0x12, 0x27, 0x37, 0x00, 0x0D, 0x0E, 0x10};
  static const uint8_t gammaNegative[] = {
      0x10, 0x0E, 0x03, 0x03, 0x0F, 0x06, 0x02, 0x08,
      0x0A, 0x13, 0x26, 0x36, 0x00, 0x0D, 0x0E, 0x10};

  panelCommand(0x01);  // Software reset
  delay(150);
  panelCommand(0x11);  // Sleep out
  delay(120);
  panelCommand(0xB1, frameRate, sizeof(frameRate));
  panelCommand(0xB2, frameRate, sizeof(frameRate));
  panelCommand(0xB3, partialFrameRate, sizeof(partialFrameRate));
  const uint8_t inversionControl = 0x03;
  panelCommand(0xB4, &inversionControl, 1);
  panelCommand(0xC0, power1, sizeof(power1));
  const uint8_t power2 = 0xC0;
  panelCommand(0xC1, &power2, 1);
  panelCommand(0xC2, power3, sizeof(power3));
  panelCommand(0xC3, power4, sizeof(power4));
  panelCommand(0xC4, power5, sizeof(power5));
  const uint8_t vcom = 0x0E;
  panelCommand(0xC5, &vcom, 1);
  panelCommand(0x21);  // Display inversion on
  const uint8_t colorMode = 0x05;
  panelCommand(0x3A, &colorMode, 1);
  panelCommand(0xE0, gammaPositive, sizeof(gammaPositive));
  panelCommand(0xE1, gammaNegative, sizeof(gammaNegative));

  // Landscape, BGR color order, mirrored vertically to match the enclosure.
  const uint8_t memoryAccess = 0xA8;
  panelCommand(0x36, &memoryAccess, 1);
  panelCommand(0x13);  // Normal display on
  delay(10);
  panelCommand(0x29);  // Main display on
  delay(100);
}

// Send the canvas to the panel, starting at row `top`.
static void pushBand(uint16_t top) {
  const uint16_t xEnd = TFT_X_GAP + SCREEN_WIDTH - 1;
  const uint16_t yStart = TFT_Y_GAP + top;
  const uint16_t yEnd = yStart + BAND_HEIGHT - 1;
  const uint8_t columns[] = {0x00, TFT_X_GAP, 0x00, static_cast<uint8_t>(xEnd)};
  const uint8_t rows[] = {0x00, static_cast<uint8_t>(yStart), 0x00,
                          static_cast<uint8_t>(yEnd)};
  panelCommand(0x2A, columns, sizeof(columns));
  panelCommand(0x2B, rows, sizeof(rows));
  panelCommand(0x2C);

  // writePixels() sends each RGB565 value high byte first, as the ST7735 wants.
  SPI.beginTransaction(SPISettings(TFT_SPI_HZ, MSBFIRST, SPI_MODE0));
  digitalWrite(TFT_CS, LOW);
  digitalWrite(TFT_DC, HIGH);
  SPI.writePixels(s_band.getBuffer(), SCREEN_WIDTH * BAND_HEIGHT * sizeof(uint16_t));
  digitalWrite(TFT_CS, HIGH);
  SPI.endTransaction();
}

static void render(const ScreenData &d) {
  for (int16_t top = 0; top < SCREEN_HEIGHT; top += BAND_HEIGHT) {
    drawScreen(s_band, top, d);
    pushBand(top);
  }
  s_shown = d;
}

template <size_t N>
static void put(char (&field)[N], const char *value) { strlcpy(field, value, N); }

static void collect(ScreenData &d) {
  const bool online = WiFi.status() == WL_CONNECTED;
  put(d.ip, (online ? WiFi.localIP() : WiFi.softAPIP()).toString().c_str());

  if (updaterInstalling()) {
    d.showJob = true;
    d.showIp = false;
    d.progress = updaterProgress();
    put(d.status, "UPDATING");
    put(d.file, "Keep plugged in");
    return;
  }

  d.tempsValid = printerStateTemperaturesValid();
  d.hotend = lroundf(printerStateHotendCurrent());
  d.hotendTarget = lroundf(printerStateHotendTarget());
  d.bed = lroundf(printerStateBedCurrent());
  d.bedTarget = lroundf(printerStateBedTarget());
  d.hasBed = d.bed > 0 || d.bedTarget > 0;

  const char *state = printJobState();
  const bool failed = !strcmp(state, "error");
  // Keep a finished or failed job on screen until the next one.
  d.showJob = printJobActive() || failed || !strcmp(state, "done");
  if (d.showJob) {
    d.progress = printJobProgress();
    d.alert = failed || !strcmp(state, "paused");
    // Printing is obvious from the percentage and the bar.
    if (strcmp(state, "printing")) {
      put(d.status, state);
      strupr(d.status);
    }
    const uint32_t min = printJobElapsedSec() / 60;
    if (min < 60) snprintf(d.corner, sizeof(d.corner), "%um", (unsigned)min);
    else snprintf(d.corner, sizeof(d.corner), "%uh %um", (unsigned)(min / 60), (unsigned)(min % 60));
    put(d.file, printJobFile().c_str());
    d.showIp = millis() / 5000 % 3 == 2;  // mostly the file name, sometimes the address
    return;
  }

  if (!online) put(d.status, "WI-FI SETUP");
  else if (!d.tempsValid) put(d.status, "NO PRINTER");
  else put(d.status, "READY");
  d.alert = !online || !d.tempsValid;
  if (online && d.tempsValid) {
    put(d.corner, printerLinkActive());
    strupr(d.corner);
  }
}

void displayBegin() {
  pinMode(TFT_BACKLIGHT, OUTPUT);
  digitalWrite(TFT_BACKLIGHT, HIGH);  // active-low: prevent a white boot flash

  pinMode(TFT_CS, OUTPUT);
  pinMode(TFT_DC, OUTPUT);
  pinMode(TFT_RST, OUTPUT);
  digitalWrite(TFT_CS, HIGH);
  digitalWrite(TFT_RST, LOW);
  delay(20);
  digitalWrite(TFT_RST, HIGH);
  delay(120);
  SPI.begin(TFT_SCLK, -1, TFT_MOSI, TFT_CS);
  panelInit();

  static ScreenData boot;
  put(boot.status, "AnglerOS");
  put(boot.ip, "Starting...");
  render(boot);

  ledcSetup(BACKLIGHT_CHANNEL, 5000, 8);
  ledcAttachPin(TFT_BACKLIGHT, BACKLIGHT_CHANNEL);
  displaySetBacklight(100);
  s_ready = true;
}

void displaySetBacklight(uint8_t percent) {
  static int shown = -1;
  if (percent == shown) return;
  shown = percent;
  ledcWrite(BACKLIGHT_CHANNEL, 255 - 255 * min<int>(percent, 100) / 100);  // active-low
}

void displayTick() {
  if (!s_ready || millis() - s_lastRefreshMs < 750) return;
  s_lastRefreshMs = millis();

  // Zeroed first, so unused bytes compare equal.
  static ScreenData now;
  memset((void *)&now, 0, sizeof(now));
  now.showIp = true;
  collect(now);
  if (memcmp(&now, &s_shown, sizeof(now))) render(now);
}
