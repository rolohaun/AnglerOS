#include "printer_uart.h"

#include <mutex>

#include "driver/gpio.h"
#include "line_buffer.h"

// T-Dongle-S3 QWIIC header. The board labels these pins RX/TX; cross them at
// the printer so the dongle's TX reaches the printer's RX and vice versa.
static const int8_t PIN_RX = 44;
static const int8_t PIN_TX = 43;

// At 250000 baud the default 256-byte buffer overflows after ~10ms, less than
// one slow filesystem call in loop(). A lost "ok" stalls the whole print.
static const size_t RX_BUFFER = 4096;

static HardwareSerial &PSER = Serial1;
static void (*s_onLine)(const String &) = nullptr;
static LineBuffer s_lines(/*printableOnly=*/true);
static std::mutex s_txMutex;  // loop() and web requests both send
static bool s_started = false;

void printerUartBegin(uint32_t baud) {
  s_lines.begin();
  PSER.setRxBufferSize(RX_BUFFER);
  PSER.begin(baud, SERIAL_8N1, PIN_RX, PIN_TX);
  // Idle the RX line high when nothing is wired to it — a floating pin picks
  // up noise that turns into junk "printer output" broadcast to the browser.
  gpio_set_pull_mode((gpio_num_t)PIN_RX, GPIO_PULLUP_ONLY);
  s_started = true;
}

bool printerUartAvailable() { return s_started; }

void printerUartOnLine(void (*cb)(const String &)) { s_onLine = cb; }

void printerSend(const String &line) {
  if (!s_started) return;
  std::lock_guard<std::mutex> lock(s_txMutex);
  PSER.write((const uint8_t *)line.c_str(), line.length());
  PSER.write((uint8_t)'\n');
}

void printerUartPump() {
  if (!s_started) return;
  uint8_t chunk[256];
  size_t n;
  while ((n = PSER.read(chunk, sizeof(chunk))) > 0) s_lines.feed(chunk, n, s_onLine);
}
