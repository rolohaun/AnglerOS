#include "web_server.h"
#include "settings_store.h"
#include "printer_link.h"
#include "system_metrics.h"
#include "storage_metrics.h"
#include "flash_led.h"
#include "gcode_store.h"
#include "machine_state.h"
#include "power.h"
#include "print_job.h"
#include "printer_state.h"
#include "updater.h"
#include "user_files.h"
#include "web_assets.h"
#include "z_offset.h"

#include <WiFi.h>
#include <LittleFS.h>
#include <ESPAsyncWebServer.h>
#include <ArduinoJson.h>
#include <memory>

static AsyncWebServer server(80);
static AsyncWebSocket ws("/ws");
static String s_fwVersion;
static volatile bool s_pendingRestart = false;

bool webServerPendingRestart() { return s_pendingRestart; }

static void sendJson(AsyncWebServerRequest *req, int code, const JsonDocument &doc) {
  String out;
  out.reserve(measureJson(doc));  // one allocation instead of repeated growth
  serializeJson(doc, out);
  req->send(code, "application/json", out);
}

static void sendOk(AsyncWebServerRequest *req) {
  req->send(200, "application/json", "{\"ok\":true}");
}

static void sendError(AsyncWebServerRequest *req, int code, const char *err) {
  JsonDocument doc;
  doc["ok"] = false;
  doc["err"] = err;
  sendJson(req, code, doc);
}

static void handleStatus(AsyncWebServerRequest *req) {
  JsonDocument doc;
  doc["fw"] = s_fwVersion;
  doc["chip"] = "LILYGO T-Dongle-S3";

  bool sta = (WiFi.getMode() & WIFI_MODE_STA) && WiFi.status() == WL_CONNECTED;
  doc["mode"] = sta ? "sta" : "ap";
  doc["ip"] = sta ? WiFi.localIP().toString() : WiFi.softAPIP().toString();
  if (sta) {
    doc["ssid"] = WiFi.SSID();
    doc["rssi"] = WiFi.RSSI();
  }
  doc["heap"] = ESP.getFreeHeap();
  doc["heap_total"] = ESP.getHeapSize();
  doc["psram"] = ESP.getFreePsram();
  doc["psram_total"] = ESP.getPsramSize();
  doc["cpu_load"] = systemCpuLoadPercent();
  doc["cpu_freq_mhz"] = getCpuFrequencyMhz();
  if (!isnan(powerChipTemp())) doc["chip_temp"] = roundf(powerChipTemp() * 10) / 10;
  doc["cool"] = powerCool();
  doc["wifi_resting"] = powerWifiResting();
  doc["uptime"] = (uint32_t)(millis() / 1000);
  doc["printer_available"] = printerLinkAvailable();
  doc["printer_link"] = printerLinkActive();
  doc["fs_used"] = storageLittleFsUsed();
  doc["fs_total"] = storageLittleFsTotal();
  doc["sd_mounted"] = storageSdMounted();
  doc["sd_status"] = storageSdStatus();
  doc["sd_type"] = storageSdType();
  doc["sd_used"] = storageSdUsed();
  doc["sd_total"] = storageSdTotal();
  doc["flash_brightness"] = flashLedBrightness();
  doc["temperatures_valid"] = printerStateTemperaturesValid();
  doc["hotend_current"] = printerStateHotendCurrent();
  doc["hotend_target"] = printerStateHotendTarget();
  doc["bed_current"] = printerStateBedCurrent();
  doc["bed_target"] = printerStateBedTarget();

  zOffsetStatus(doc["z_offset"].to<JsonObject>());

  machineStateStatus(doc["machine"].to<JsonObject>());

  JsonObject pj = doc["print"].to<JsonObject>();
  pj["state"] = printJobState();
  pj["file"] = printJobFile();
  pj["command"] = printJobCurrentCommand();
  pj["progress"] = printJobProgress();
  pj["elapsed"] = printJobElapsedSec();
  pj["recovered"] = printJobRecovered();
  pj["bytes_sent"] = printJobBytesSent();
  pj["bytes_total"] = printJobBytesTotal();
  pj["storage"] = gcodeOnSd() ? "sd" : "littlefs";

  sendJson(req, 200, doc);
}

// ---- G-code files + print control ------------------------------------------

static void handleGcodeList(AsyncWebServerRequest *req) {
  JsonDocument doc;
  doc["storage"] = gcodeOnSd() ? "sd" : "littlefs";
  doc["free"] = gcodeFreeBytes();
  JsonArray files = doc["files"].to<JsonArray>();

  File dir = gcodeFs().open("/gcode");
  if (dir && dir.isDirectory()) {
    File f;
    while ((f = dir.openNextFile())) {
      if (!f.isDirectory()) {
        JsonObject o = files.add<JsonObject>();
        String name = f.name();
        int slash = name.lastIndexOf('/');
        o["name"] = slash >= 0 ? name.substring(slash + 1) : name;
        o["size"] = (uint32_t)f.size();
      }
      f.close();
    }
  }

  sendJson(req, 200, doc);
}

// Sends a file, or its first `bytes`, for the browser to draw. Never during a
// print: the job reads its next lines from the same card.
static void handleGcodeFile(AsyncWebServerRequest *req) {
  if (!req->hasParam("name")) {
    sendError(req, 400, "name required");
    return;
  }
  if (printJobActive()) {
    sendError(req, 409, "printing");
    return;
  }
  auto file = std::make_shared<File>(gcodeOpen(req->getParam("name")->value()));
  if (!*file || file->isDirectory()) {
    sendError(req, 404, "not found");
    return;
  }
  size_t len = file->size();
  if (req->hasParam("bytes")) {
    const long most = req->getParam("bytes")->value().toInt();
    if (most > 0 && (size_t)most < len) len = most;
  }
  AsyncWebServerResponse *res = req->beginResponse(
      "text/plain", len, [file, len](uint8_t *buf, size_t room, size_t sent) -> size_t {
        if (printJobActive() || sent >= len) return 0;  // 0 ends the reply
        powerNoteActivity();
        return file->read(buf, min(room, len - sent));
      });
  res->addHeader("Cache-Control", "no-store");
  req->send(res);
}

// One upload runs at a time; its state is only touched from the AsyncTCP task.
// `owner` is the request that holds the slot, from its first chunk until its
// reply is sent or its connection drops.
static struct {
  AsyncWebServerRequest *owner = nullptr;
  File file;
  String name;
  bool completed = false;
  int errCode = 0;  // HTTP status once the upload has failed
  const char *err = nullptr;
  size_t buffered = 0;
} s_upload;

// Word-aligned so the SDMMC driver can DMA whole multi-sector writes straight
// from it instead of bouncing one sector at a time.
alignas(4) static uint8_t s_uploadBuf[32 * 1024];

static void uploadFail(int code, const char *err) {
  s_upload.errCode = code;
  s_upload.err = err;
}

static void uploadFlush() {
  if (!s_upload.buffered) return;
  const size_t written = s_upload.file.write(s_uploadBuf, s_upload.buffered);
  if (written != s_upload.buffered) uploadFail(507, "not enough storage");
  s_upload.buffered = 0;
}

static void uploadWrite(const uint8_t *data, size_t len) {
  while (len && s_upload.file && !s_upload.err) {
    const size_t n = min(sizeof(s_uploadBuf) - s_upload.buffered, len);
    memcpy(s_uploadBuf + s_upload.buffered, data, n);
    s_upload.buffered += n;
    data += n;
    len -= n;
    if (s_upload.buffered == sizeof(s_uploadBuf)) uploadFlush();
  }
}

// Close the file, deleting it unless every byte arrived and was written.
static void uploadClose(bool complete) {
  if (!s_upload.file) return;
  if (complete && !s_upload.err) uploadFlush();
  s_upload.file.close();
  s_upload.completed = complete && !s_upload.err;
  if (!s_upload.completed) gcodeDelete(s_upload.name);
  storageMarkDirty();  // refresh cached free-space numbers from loop()
}

static void uploadRelease(AsyncWebServerRequest *req) {
  if (s_upload.owner != req) return;
  uploadClose(false);  // no-op unless the client vanished mid-upload
  s_upload.owner = nullptr;
}

static void uploadBegin(AsyncWebServerRequest *req, const String &filename,
                        size_t totalBytes) {
  if (s_upload.owner && s_upload.owner != req) return;  // busy: see uploadResult()
  if (!s_upload.owner) {
    s_upload.owner = req;
    req->onDisconnect([req]() { uploadRelease(req); });
  }
  uploadClose(false);
  s_upload.name = gcodeSanitizeName(filename);
  s_upload.completed = false;
  s_upload.errCode = 0;
  s_upload.err = nullptr;
  s_upload.buffered = 0;

  if (printJobActive() && s_upload.name == printJobFile()) {
    uploadFail(409, "file is printing");
  } else if (totalBytes + 65536 > gcodeFreeBytes()) {
    // Clearly can't fit (leaving ~64KB headroom).
    uploadFail(507, "not enough storage");
  } else {
    s_upload.file = gcodeCreate(s_upload.name);
    if (!s_upload.file) uploadFail(507, "could not create file");
  }
}

static void handleGcodeUploadChunk(AsyncWebServerRequest *req, String filename,
                                   size_t index, uint8_t *data, size_t len, bool final) {
  powerNoteActivity();
  if (index == 0) uploadBegin(req, filename, req->contentLength());
  if (s_upload.owner != req) return;
  uploadWrite(data, len);
  if (final) uploadClose(true);
}

static void handleGcodeUploadBody(AsyncWebServerRequest *req, uint8_t *data,
                                  size_t len, size_t index, size_t total) {
  powerNoteActivity();
  if (index == 0) {
    uploadBegin(req, req->hasParam("name") ? req->getParam("name")->value() : "upload.gcode",
                total);
  }
  if (s_upload.owner != req) return;
  uploadWrite(data, len);
  if (index + len == total) uploadClose(true);
}

// Free the upload slot and report how it went: nullptr on success, otherwise
// the error, with the HTTP status in `code`.
static const char *uploadResult(AsyncWebServerRequest *req, int &code) {
  if (s_upload.owner != req) {
    code = s_upload.owner ? 409 : 400;
    return s_upload.owner ? "another upload is in progress" : "file required";
  }
  const bool completed = s_upload.completed;
  uploadRelease(req);
  code = s_upload.err ? s_upload.errCode : (completed ? 200 : 400);
  return s_upload.err ? s_upload.err : (completed ? nullptr : "file required");
}

static void handleGcodeUploadDone(AsyncWebServerRequest *req) {
  int code;
  if (const char *err = uploadResult(req, code)) sendError(req, code, err);
  else sendOk(req);
}

// ---- OctoPrint compatibility (OrcaSlicer) ---------------------------------

// OrcaSlicer's Octo/Klipper host first probes this endpoint and requires an
// `api` field plus a `text` value beginning with "OctoPrint". AnglerOS only
// implements the small OctoPrint API subset needed for direct uploads.
static void handleOctoVersion(AsyncWebServerRequest *req) {
  JsonDocument doc;
  doc["api"] = "0.1";
  doc["server"] = "1.11.0";
  doc["text"] = "OctoPrint 1.11.0 (AnglerOS compatibility)";
  doc["angleros"] = s_fwVersion;

  sendJson(req, 200, doc);
}

static bool postParamIsTrue(AsyncWebServerRequest *req, const char *name) {
  if (!req->hasParam(name, true)) return false;
  String value = req->getParam(name, true)->value();
  value.trim();
  return value == "1" || value.equalsIgnoreCase("true") || value.equalsIgnoreCase("yes");
}

// OctoPrint clients expect errors as {"error": "..."}.
static void sendOctoError(AsyncWebServerRequest *req, int code, const char *err) {
  JsonDocument doc;
  doc["error"] = err;
  sendJson(req, code, doc);
}

static void handleOctoUploadDone(AsyncWebServerRequest *req) {
  int code;
  if (const char *err = uploadResult(req, code)) {
    sendOctoError(req, code, err);
    return;
  }

  const String name = s_upload.name;
  if (postParamIsTrue(req, "print")) {
    if (!printerLinkAvailable()) {
      sendOctoError(req, 409, "File uploaded, but the printer is not connected");
      return;
    }
    if (!printJobStart(name)) {
      sendOctoError(req, 409, "File uploaded, but the printer is busy");
      return;
    }
  }

  // Match the useful portion of OctoPrint's upload response. OrcaSlicer only
  // requires a successful HTTP status, while the metadata keeps the endpoint
  // friendly to other OctoPrint upload clients.
  JsonDocument doc;
  doc["done"] = true;
  JsonObject files = doc["files"].to<JsonObject>();
  JsonObject local = files["local"].to<JsonObject>();
  local["name"] = name;
  local["display"] = name;
  local["path"] = name;
  local["origin"] = "local";
  local["type"] = "machinecode";
  JsonArray typePath = local["typePath"].to<JsonArray>();
  typePath.add("machinecode");

  sendJson(req, 201, doc);
}

static void handlePrintControl(AsyncWebServerRequest *req) {
  String action = req->url().substring(req->url().lastIndexOf('/') + 1);
  bool ok = true;
  const char *err = nullptr;

  if (action == "start") {
    if (!req->hasParam("name", true) && !req->hasParam("name")) {
      ok = false; err = "name required";
    } else {
      String name = req->hasParam("name", true) ? req->getParam("name", true)->value()
                                                : req->getParam("name")->value();
      if (!printerLinkAvailable()) {
        ok = false; err = "printer not connected";
      } else if (!printJobStart(name)) {
        ok = false; err = "could not start (busy or file missing)";
      }
    }
  } else if (action == "pause") {
    printJobPause();
  } else if (action == "resume") {
    printJobResume();
  } else if (action == "cancel") {
    printJobCancel();
  } else {
    ok = false; err = "unknown action";
  }

  JsonDocument doc;
  doc["ok"] = ok;
  if (err) doc["err"] = err;
  doc["state"] = printJobState();
  sendJson(req, ok ? 200 : 409, doc);
}

static void handleFlashStatus(AsyncWebServerRequest *req) {
  JsonDocument doc;
  doc["brightness"] = flashLedBrightness();

  sendJson(req, 200, doc);
}

static void handleFlashSave(AsyncWebServerRequest *req) {
  if (!req->hasParam("brightness", true)) {
    sendError(req, 400, "brightness required");
    return;
  }
  int value = req->getParam("brightness", true)->value().toInt();
  flashLedSetBrightness((uint8_t)max(0, min(100, value)));
  sendOk(req);
}

// POST /api/wifi  (form params: ssid, pass) — save creds, then reboot into STA.
static void handleWifiSave(AsyncWebServerRequest *req) {
  if (!req->hasParam("ssid", true)) {
    sendError(req, 400, "ssid required");
    return;
  }
  String ssid = req->getParam("ssid", true)->value();
  String pass = req->hasParam("pass", true) ? req->getParam("pass", true)->value() : "";
  settingsSaveWifi(ssid, pass);
  sendOk(req);
  s_pendingRestart = true;  // main loop reboots shortly after the reply flushes.
}

// A line arrived from the printer — fan it out to every connected browser.
static void broadcastPrinterLine(const String &line) {
  if (!ws.count()) return;
  // A print acks every command. The UI hides those bare "ok"s, and queueing
  // hundreds a second crowds real output out of the 32-message client queues.
  if (printJobActive() && line == "ok") return;
  ws.textAll(line);
}

// Drop sockets left behind by closed tabs and sleeping laptops.
void webServerTick() {
  static uint32_t lastMs = 0;
  if (millis() - lastMs < 1000) return;
  lastMs = millis();
  ws.cleanupClients();
}

// During a print the reply to this command must be counted, or the job would
// take it for its own and send the next line early. An emergency stop gets no
// reply, and neither does a comment.
static void sendFromBrowser(const String &cmd) {
  const bool answered = isalpha((unsigned char)cmd[0]) && !cmd.startsWith("M112");
  if (!answered || !printJobInject(cmd.c_str())) printerLinkSend(cmd);
}

// A browser sent a G-code line — forward it to the printer. (The browser echoes
// its own sent commands locally, so ws.textAll is only ever called from loop(),
// avoiding a cross-task race on the socket.)
static void onWsEvent(AsyncWebSocket *, AsyncWebSocketClient *, AwsEventType type,
                      void *arg, uint8_t *data, size_t len) {
  if (type != WS_EVT_DATA) return;
  powerNoteActivity();
  AwsFrameInfo *info = (AwsFrameInfo *)arg;
  if (!(info->final && info->index == 0 && info->len == len)) return;
  if (info->opcode != WS_TEXT) return;

  String msg((const char *)data, len);
  msg.trim();
  if (!msg.length()) return;
  String first;
  if (zOffsetBeforeCommand(msg.c_str(), first)) sendFromBrowser(first);
  sendFromBrowser(msg);
  zOffsetConsoleCommand(msg.c_str());
}

// adjust=<mm> moves the nozzle (negative = down); save=true stores the result.
static void handleZOffset(AsyncWebServerRequest *req) {
  const char *err = "adjust or save required";
  if (req->hasParam("adjust", true)) {
    err = zOffsetAdjust(req->getParam("adjust", true)->value().toFloat());
  } else if (postParamIsTrue(req, "save")) {
    err = zOffsetSave();
  }
  if (err) {
    sendError(req, 409, err);
    return;
  }
  JsonDocument doc;
  doc["ok"] = true;
  zOffsetStatus(doc["z_offset"].to<JsonObject>());
  sendJson(req, 200, doc);
}

// GET returns a JSON file from LittleFS (or `fallback` before it is first
// saved); POST replaces it, streaming the body to flash as it arrives.
static void serveJsonFile(const char *uri, const char *path, const char *fallback) {
  server.on(uri, HTTP_GET, [path, fallback](AsyncWebServerRequest *req) {
    if (LittleFS.exists(path)) req->send(LittleFS, path, "application/json");
    else req->send(200, "application/json", fallback);
  });
  server.on(
      uri, HTTP_POST, sendOk, nullptr,
      [path](AsyncWebServerRequest *req, uint8_t *data, size_t len, size_t index,
             size_t total) {
        // Replace the old file only once the new one is complete.
        const String tmp = String(path) + ".tmp";
        if (index == 0) req->_tempFile = LittleFS.open(tmp, "w");
        if (!req->_tempFile) return;
        req->_tempFile.write(data, len);
        if (index + len == total) {
          const bool complete = req->_tempFile.size() == total;
          req->_tempFile.close();
          if (complete && LittleFS.rename(tmp, path)) userFileBackup(path);
          storageMarkDirty();
        }
      });
}

// GET reports the updater's state; POST action=check|install starts one.
static void handleUpdate(AsyncWebServerRequest *req) {
  if (req->method() == HTTP_POST) {
    const String action = req->hasParam("action", true) ? req->getParam("action", true)->value() : "";
    const char *err = action == "check"     ? updaterCheck()
                      : action == "install" ? updaterInstall()
                                            : "unknown action";
    if (err) {
      sendError(req, 409, err);
      return;
    }
  }
  JsonDocument doc;
  updaterStatus(doc.to<JsonObject>());
  sendJson(req, 200, doc);
}

// The web interface is built into the firmware (scripts/embed_web.py). Browsers
// recheck the ETag on every load, so an update shows up right away.
static void handleWebAsset(AsyncWebServerRequest *req) {
  const String url = req->url();
  if (url.startsWith("/api/")) {
    sendError(req, 404, "not found");
    return;
  }
  const WebAsset *found = nullptr, *index = nullptr;
  for (const WebAsset &a : WEB_ASSETS) {
    if (url == a.path) found = &a;
    if (!strcmp(a.path, "/index.html")) index = &a;
  }
  if (!found) found = index;  // SPA fallback so client-side navigation resolves

  AsyncWebServerResponse *res;
  if (req->header("If-None-Match") == found->etag) {
    res = req->beginResponse(304);
  } else {
    res = req->beginResponse(200, found->type, found->data, found->size);
    res->addHeader("Content-Encoding", "gzip");
  }
  res->addHeader("ETag", found->etag);
  res->addHeader("Cache-Control", "no-cache");
  req->send(res);
}

void webServerBegin(const char *fwVersion) {
  s_fwVersion = fwVersion;

  ws.onEvent(onWsEvent);
  server.addHandler(&ws);
  printerLinkOnLine(&broadcastPrinterLine);

  // Open pages poll the status all the time; anything else is someone using it.
  server.addMiddleware([](AsyncWebServerRequest *req, ArMiddlewareNext next) {
    if (req->url() != "/api/status") powerNoteActivity();
    next();
  });

  server.on("/api/status", HTTP_GET, handleStatus);
  server.on("/api/power", HTTP_POST, [](AsyncWebServerRequest *req) {
    if (!req->hasParam("cool", true)) {
      sendError(req, 400, "cool required");
      return;
    }
    powerSetCool(postParamIsTrue(req, "cool"));
    sendOk(req);
  });
  server.on("/api/wifi", HTTP_POST, handleWifiSave);
  server.on("/api/flash", HTTP_GET, handleFlashStatus);
  server.on("/api/flash", HTTP_POST, handleFlashSave);

  server.on("/api/zoffset", HTTP_POST, handleZOffset);
  server.on("/api/update", HTTP_GET | HTTP_POST, handleUpdate);

  // G-code file management + print control.
  server.on("/api/gcode/list", HTTP_GET, handleGcodeList);
  server.on("/api/gcode/file", HTTP_GET, handleGcodeFile);
  server.on("/api/gcode/upload", HTTP_POST, handleGcodeUploadDone,
            handleGcodeUploadChunk, handleGcodeUploadBody);

  // OrcaSlicer: choose the Octo/Klipper host type. It probes /api/version and
  // sends a multipart upload to /api/files/local (optionally with print=true).
  server.on("/api/version", HTTP_GET, handleOctoVersion);
  server.on("/api/files/local", HTTP_POST, handleOctoUploadDone,
            handleGcodeUploadChunk);
  server.on("/api/gcode/delete", HTTP_POST, [](AsyncWebServerRequest *req) {
    if (!req->hasParam("name", true)) {
      sendError(req, 400, "name required");
      return;
    }
    String name = req->getParam("name", true)->value();
    if (printJobActive() && gcodeSanitizeName(name) == printJobFile()) {
      sendError(req, 409, "file is printing");
      return;
    }
    if (!gcodeDelete(name)) {
      sendError(req, 404, "not found");
      return;
    }
    storageMarkDirty();
    sendOk(req);
  });
  server.on("/api/print/start", HTTP_POST, handlePrintControl);
  server.on("/api/print/pause", HTTP_POST, handlePrintControl);
  server.on("/api/print/resume", HTTP_POST, handlePrintControl);
  server.on("/api/print/cancel", HTTP_POST, handlePrintControl);

  serveJsonFile("/api/settings", "/settings.json", "{}");  // UI settings (printer name)
  serveJsonFile("/api/macros", "/macros.json", "[]");      // array of { name, gcode }
  serveJsonFile("/api/config", "/printer.json", "{}");     // form values + config.ini

  // Everything else is the web interface.
  server.onNotFound(handleWebAsset);

  server.begin();
}
