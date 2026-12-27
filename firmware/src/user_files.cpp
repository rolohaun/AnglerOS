#include "user_files.h"

#include <FS.h>
#include <LittleFS.h>
#include <SD_MMC.h>

#include "storage_metrics.h"

static const char *SD_DIR = "/angleros";
static const char *FILES[] = {"/settings.json", "/macros.json", "/printer.json"};

// Goes through a temporary file, so losing power can't leave half a copy.
static bool copyFile(fs::FS &from, const String &src, fs::FS &to, const String &dst) {
  File in = from.open(src, "r");
  if (!in || in.isDirectory()) return false;
  const String tmp = dst + ".tmp";
  File out = to.open(tmp, "w");
  if (!out) return false;
  uint8_t buf[512];
  size_t n, total = 0;
  bool ok = true;
  while (ok && (n = in.read(buf, sizeof(buf))) > 0) {
    ok = out.write(buf, n) == n;
    total += n;
  }
  ok = ok && total == in.size();
  out.close();
  in.close();
  if (ok) {
    if (to.exists(dst)) to.remove(dst);  // FAT can't rename over a file
    ok = to.rename(tmp, dst);
  } else {
    to.remove(tmp);
  }
  return ok;
}

void userFilesBegin() {
  if (!storageSdMounted()) return;
  if (!SD_MMC.exists(SD_DIR)) SD_MMC.mkdir(SD_DIR);
  for (const char *path : FILES) {
    const String onSd = String(SD_DIR) + path;
    const bool internal = LittleFS.exists(path);
    // Power lost between copyFile's remove and rename: finish the job.
    if (!SD_MMC.exists(onSd) && SD_MMC.exists(onSd + ".tmp") && !internal) {
      SD_MMC.rename(onSd + ".tmp", onSd);
    }
    const bool card = SD_MMC.exists(onSd);
    if (internal && !card) {
      copyFile(LittleFS, path, SD_MMC, onSd);
    } else if (card && !internal && copyFile(SD_MMC, onSd, LittleFS, path)) {
      Serial.printf("[files] restored %s from the SD card\n", path);
    }
  }
}

void userFileBackup(const char *path) {
  if (storageSdMounted()) copyFile(LittleFS, path, SD_MMC, String(SD_DIR) + path);
}
