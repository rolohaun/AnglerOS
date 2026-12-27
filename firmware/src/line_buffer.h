// Assembles a byte stream from the printer into lines. Shared by the USB and
// UART transports.
#pragma once
#include <Arduino.h>

class LineBuffer {
 public:
  using Handler = void (*)(const String &);

  // printableOnly drops everything but printable ASCII, for links where line
  // noise can masquerade as data.
  explicit LineBuffer(bool printableOnly) : printableOnly_(printableOnly) {}

  void begin() { line_.reserve(MAX_LINE + 1); }  // no reallocation while running

  void feed(const uint8_t *data, size_t len, Handler onLine) {
    for (size_t i = 0; i < len; i++) {
      const char c = (char)data[i];
      if (c == '\n') {
        if (line_.length() && onLine) onLine(line_);
        line_ = "";
      } else if (printableOnly_ ? (c >= 32 && c < 127) : (c != '\r')) {
        line_ += c;
        if (line_.length() > MAX_LINE) line_ = "";  // runaway guard
      }
    }
  }

 private:
  static const size_t MAX_LINE = 512;
  const bool printableOnly_;
  String line_;
};
