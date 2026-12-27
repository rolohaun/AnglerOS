#include "system_metrics.h"

static uint32_t s_windowStartUs = 0;
static uint32_t s_busyUs = 0;
static volatile uint8_t s_cpuLoad = 0;

void systemMetricsAddBusy(uint32_t us) {
  s_busyUs += us;
  const uint32_t elapsed = micros() - s_windowStartUs;
  if (elapsed < 1000000) return;

  s_cpuLoad = (uint8_t)min<uint32_t>(100, s_busyUs / (elapsed / 100));
  s_busyUs = 0;
  s_windowStartUs += elapsed;
}

uint8_t systemCpuLoadPercent() { return s_cpuLoad; }
