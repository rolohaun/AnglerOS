#include "updater.h"

#include <WiFi.h>
#include <esp_http_client.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>

#include <atomic>
#include <memory>
#include <mutex>

#include "build_info.h"
#include "power.h"
#include "print_job.h"
#include "printer_state.h"

// From ESP-IDF. Arduino's own esp_crt_bundle.h hides the header that declares it.
extern "C" esp_err_t esp_crt_bundle_attach(void *conf);

static const char *BASE_URL = "https://rolohaun.github.io/AnglerOS/firmware/";
static const uint32_t FIRST_CHECK_MS = 60UL * 1000UL;
static const uint32_t CHECK_INTERVAL_MS = 24UL * 60UL * 60UL * 1000UL;
static const uint32_t HEALTHY_AFTER_MS = 30UL * 1000UL;
static const uint32_t NO_WIFI_ROLLBACK_MS = 5UL * 60UL * 1000UL;

enum class State { Idle, Checking, Ready, Installing, Restarting };

static std::atomic<State> s_state{State::Idle};
static std::atomic<int> s_progress{0};
static std::atomic<uint32_t> s_restartMs{0};

// Written by the worker task, read by web requests.
static std::mutex s_mutex;
using Lock = std::lock_guard<std::mutex>;
static struct {
  String version, file, sha256;
  uint32_t build = 0, size = 0;
} s_latest;
static const char *s_error = nullptr;
static bool s_checked = false;

// Arduino normally accepts a new image before setup() runs. Wait for
// updaterTick() to see it working instead.
extern "C" bool verifyRollbackLater() { return true; }

static void fail(const char *err) {
  Lock lock(s_mutex);
  s_error = err;
}

// GET a file, passing each block to `sink`, which returns false to stop.
// The server's certificate is checked against the built-in root bundle.
template <typename Sink>
static bool download(const String &name, size_t maxSize, Sink sink, int *httpStatus = nullptr) {
  const String url = String(BASE_URL) + name;
  esp_http_client_config_t cfg = {};
  cfg.url = url.c_str();
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  cfg.timeout_ms = 15000;
  cfg.buffer_size = 2048;  // GitHub sends long headers
  esp_http_client_handle_t http = esp_http_client_init(&cfg);
  if (!http) return false;

  bool ok = false;
  if (esp_http_client_open(http, 0) == ESP_OK) {
    const int length = esp_http_client_fetch_headers(http);
    const int code = esp_http_client_get_status_code(http);
    if (httpStatus) *httpStatus = code;
    if (code == 200 && length > 0 && (size_t)length <= maxSize) {
      std::unique_ptr<uint8_t[]> buf(new uint8_t[4096]);
      int total = 0, n;
      while ((n = esp_http_client_read(http, (char *)buf.get(), 4096)) > 0) {
        if (!sink(buf.get(), (size_t)n)) break;
        total += n;
        vTaskDelay(1);  // let the web server and USB tasks run
      }
      ok = total == length;
    }
  }
  esp_http_client_cleanup(http);
  return ok;
}

static bool isHexDigest(const String &s) {
  if (s.length() != 64) return false;
  for (char c : s) if (!isxdigit((unsigned char)c)) return false;
  return true;
}

static void checkTask(void *) {
  {
    String body;
    int code = 0;  // stays 0 if the secure connection itself failed
    const bool got = download("update.json", 2048, [&](const uint8_t *data, size_t len) {
      return body.concat((const char *)data, len);
    }, &code);
    JsonDocument doc;
    if (code == 404) {
      fail("no update has been published yet");
    } else if (!got || deserializeJson(doc, body)) {
      fail("could not reach the GitHub update page");
    } else {
      const String file = doc["file"] | "", sha = doc["sha256"] | "";
      const uint32_t build = doc["build"] | 0, size = doc["size"] | 0;
      Lock lock(s_mutex);
      if (!build || !size || file.indexOf('/') >= 0 || !file.endsWith(".bin") || !isHexDigest(sha)) {
        s_error = "the published update is not valid";
      } else {
        s_latest.version = doc["version"] | "";
        s_latest.build = build;
        s_latest.size = size;
        s_latest.file = file;
        s_latest.sha256 = sha;
        s_checked = true;
      }
    }
  }
  s_state = State::Ready;
  vTaskDelete(nullptr);
}

static const char *install() {
  String file, sha;
  uint32_t size;
  {
    Lock lock(s_mutex);
    file = s_latest.file;
    sha = s_latest.sha256;
    size = s_latest.size;
  }

  const esp_partition_t *slot = esp_ota_get_next_update_partition(nullptr);
  if (!slot || size > slot->size) return "the update does not fit";
  esp_ota_handle_t ota;
  // Erase as we go: erasing the whole slot first would stall everything.
  if (esp_ota_begin(slot, OTA_WITH_SEQUENTIAL_WRITES, &ota) != ESP_OK) return "could not prepare the update";

  mbedtls_sha256_context hash;
  mbedtls_sha256_init(&hash);
  mbedtls_sha256_starts_ret(&hash, 0);
  uint32_t written = 0;
  bool flashOk = true;
  const bool got = download(file, size, [&](const uint8_t *data, size_t len) {
    mbedtls_sha256_update_ret(&hash, data, len);
    flashOk = esp_ota_write(ota, data, len) == ESP_OK;
    written += len;
    s_progress = (int)((uint64_t)written * 100 / size);
    return flashOk;
  });
  uint8_t digest[32];
  mbedtls_sha256_finish_ret(&hash, digest);
  mbedtls_sha256_free(&hash);

  char hex[65];
  for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
  const char *err = !flashOk ? "could not write the update"
                    : !got || written != size ? "the download was interrupted"
                    : !sha.equalsIgnoreCase(hex) ? "the download was damaged"
                                                 : nullptr;
  if (err) {
    esp_ota_abort(ota);
    return err;
  }
  // esp_ota_end() also checks the image itself before it can be selected.
  if (esp_ota_end(ota) != ESP_OK || esp_ota_set_boot_partition(slot) != ESP_OK) {
    return "the update is not usable";
  }
  return nullptr;
}

static void installTask(void *) {
  if (const char *err = install()) {
    fail(err);
    s_state = State::Ready;
  } else {
    s_restartMs = millis();
    s_state = State::Restarting;
  }
  vTaskDelete(nullptr);
}

static const char *startTask(TaskFunction_t task, State state) {
  const State before = s_state;
  powerNoteActivity();
  fail(nullptr);
  s_state = state;
  if (xTaskCreatePinnedToCore(task, "updater", 10240, nullptr, 1, nullptr, 0) == pdPASS) return nullptr;
  s_state = before;
  return "not enough memory";
}

const char *updaterCheck() {
  if (s_state != State::Idle && s_state != State::Ready) return "already busy";
  if (WiFi.status() != WL_CONNECTED) return "no Wi-Fi connection";
  if (printJobActive()) return "wait for the print to finish";
  return startTask(checkTask, State::Checking);
}

const char *updaterInstall() {
  if (s_state != State::Ready) return "check for updates first";
  if (WiFi.status() != WL_CONNECTED) return "no Wi-Fi connection";
  if (printJobActive()) return "wait for the print to finish";
  // Nothing watches the printer while the dongle restarts.
  if (printerStateTemperaturesValid() &&
      (printerStateHotendTarget() > 0 || printerStateBedTarget() > 0)) {
    return "turn the heaters off first";
  }
  {
    Lock lock(s_mutex);
    if (!s_checked || s_latest.build <= ANGLEROS_BUILD) return "no update available";
  }
  s_progress = 0;
  return startTask(installTask, State::Installing);
}

bool updaterInstalling() { return s_state == State::Installing || s_state == State::Restarting; }
int updaterProgress() { return s_progress; }

bool updaterPendingRestart() {
  // Leave browsers time to see that it finished.
  return s_state == State::Restarting && millis() - s_restartMs > 2500;
}

void updaterStatus(JsonObject out) {
  static const char *names[] = {"idle", "checking", "ready", "installing", "restarting"};
  Lock lock(s_mutex);
  out["state"] = names[(int)s_state.load()];
  out["version"] = ANGLEROS_VERSION;
  out["build"] = ANGLEROS_BUILD;
  out["progress"] = s_progress.load();
  if (s_error) out["error"] = s_error;
  if (s_checked) {
    out["latest_version"] = s_latest.version;
    out["latest_build"] = s_latest.build;
    out["available"] = s_latest.build > ANGLEROS_BUILD;
  }
  // Set when the bootloader gave up on an update and went back.
  out["rolled_back"] = esp_ota_get_last_invalid_partition() != nullptr;
}

static void confirmImage() {
  static bool settled = false;
  if (settled || millis() < HEALTHY_AFTER_MS) return;
  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) != ESP_OK ||
      state != ESP_OTA_IMG_PENDING_VERIFY) {
    settled = true;
  } else if (WiFi.status() == WL_CONNECTED) {
    esp_ota_mark_app_valid_cancel_rollback();
    settled = true;
  } else if (millis() > NO_WIFI_ROLLBACK_MS && !printJobActive()) {
    // It was installed over Wi-Fi, so a build that can't join is broken.
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }
}

void updaterTick() {
  confirmImage();
  static uint32_t lastMs = 0;
  static uint32_t waitMs = FIRST_CHECK_MS;
  if (millis() - lastMs < waitMs) return;
  lastMs = millis();
  // Busy or offline: try again in a minute.
  waitMs = updaterCheck() ? FIRST_CHECK_MS : CHECK_INTERVAL_MS;
}
