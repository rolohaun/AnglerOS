#include "printer_link.h"
#include "machine_state.h"
#include "printer_uart.h"
#include "printer_usb.h"
#include "print_job.h"
#include "printer_state.h"
#include "z_offset.h"

static void (*s_cb)(const String &) = nullptr;

static void onLineFromTransport(const String &line) {
  printerStateHandleLine(line);
  zOffsetHandleLine(line);
  machineStateHandleLine(line);
  printJobHandlePrinterLine(line);  // consume acks for the streaming job
  if (s_cb) s_cb(line);
}

void printerLinkBegin(uint32_t uartBaud) {
  printerUartOnLine(&onLineFromTransport);
  printerUartBegin(uartBaud);
  printerUsbOnLine(&onLineFromTransport);
  printerUsbBegin();
}

void printerLinkPump() {
  printerUartPump();
  printerUsbPump();
}

void printerLinkWait(uint32_t ms) { printerUsbWait(ms); }

void printerLinkOnLine(void (*cb)(const String &)) { s_cb = cb; }

void printerLinkSend(const String &line) {
  machineStateHandleSent(line.c_str());
  // Prefer USB when a printer is actually attached; UART otherwise.
  if (printerUsbConnected()) {
    printerUsbSend(line);
  } else {
    printerSend(line);
  }
}

bool printerLinkAvailable() {
  return printerUsbConnected() || printerUartAvailable();
}

const char *printerLinkActive() {
  if (printerUsbConnected()) return "usb";
  if (printerUartAvailable()) return "uart";
  return "none";
}
