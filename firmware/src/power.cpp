#include "power.h"

#include <WiFi.h>

#include <atomic>

#include "display.h"
#include "print_job.h"
#include "settings_store.h"
#include "updater.h"

static const uint32_t AWAKE_MS = 20UL * 1000UL;            // full speed after use
static const uint32_t DIM_AFTER_MS = 5UL * 60UL * 1000UL;  // then the screen dims
static const uint32_t TEMP_INTERVAL_MS = 5000;

static const uint32_t CPU_FULL = 240, CPU_COOL = 160, CPU_IDLE = 80;  // Wi-Fi needs 80
static const uint8_t SCREEN_FULL = 100, SCREEN_COOL = 45, SCREEN_DIM = 10;

static std::atomic<bool> s_cool{true};
static std::atomic<bool> s_resting{false};
static std::atomic<uint32_t> s_activeMs{0};
static std::atomic<float> s_chipTemp{NAN};
static uint32_t s_screenMs = 0;  // last time the screen was worth lighting

void powerBegin() {
  s_cool = settingsLoadCool();
  WiFi.setSleep(false);
  powerNoteActivity();
  s_screenMs = millis();
}

void powerNoteActivity() { s_activeMs = millis(); }

bool powerCool() { return s_cool; }
float powerChipTemp() { return s_chipTemp; }
bool powerWifiResting() { return s_resting; }

void powerSetCool(bool on) {
  if (s_cool.exchange(on) != on) settingsSaveCool(on);
}

void powerTick() {
  static uint32_t tickMs = 0, tempMs = 0;
  const uint32_t now = millis();
  if (now - tickMs < 50) return;
  tickMs = now;

  const uint32_t active = s_activeMs;  // may be newer than `now`
  const bool awake = updaterInstalling() || (int32_t)(now - active) < (int32_t)AWAKE_MS;
  const bool printing = printJobActive();
  if (awake || printing) s_screenMs = now;

  uint32_t mhz = CPU_FULL;
  uint8_t screen = SCREEN_FULL;
  if (s_cool) {
    mhz = awake || printing ? CPU_COOL : CPU_IDLE;
    screen = now - s_screenMs < DIM_AFTER_MS ? SCREEN_COOL : SCREEN_DIM;
  }
  if (getCpuFrequencyMhz() != mhz) setCpuFrequencyMhz(mhz);
  displaySetBacklight(screen);

  // Resting adds up to a few hundred ms to the first request after a pause.
  // The setup access point can't rest.
  const bool rest = s_cool && !awake && WiFi.getMode() == WIFI_MODE_STA && WiFi.status() == WL_CONNECTED;
  if (rest != s_resting && WiFi.setSleep(rest ? WIFI_PS_MIN_MODEM : WIFI_PS_NONE)) s_resting = rest;

  if (isnan(s_chipTemp) || now - tempMs >= TEMP_INTERVAL_MS) {
    tempMs = now;
    s_chipTemp = temperatureRead();
  }
}
