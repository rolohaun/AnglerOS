#pragma once
#include <Arduino.h>

// Report how long one loop() pass spent working (as opposed to waiting).
void systemMetricsAddBusy(uint32_t us);

// Share of the last second loop() spent working, 0-100.
uint8_t systemCpuLoadPercent();
