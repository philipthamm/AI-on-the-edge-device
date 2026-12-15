#include "ReadingDiagnostics.h"
#include "ClassFlowControll.h"
#include "ClassLogFile.h"

#include <algorithm>
#include <cstdio>
#include <dirent.h>
#include <memory>
#include <sys/stat.h>
#include <unistd.h>

#include "cJSON.h"

namespace {
constexpr char root[] = "/sdcard/log/diagnostics";
constexpr char rawPath[] = "/sdcard/img_tmp/diagnostic-raw.jpg";
constexpr char tag[] = "READING DIAGNOSTICS";
constexpr size_t maxCaptures = 60;
using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
std::vector<std::string> captures;
std::vector<std::string> waitingForNext;
std::string previousAccepted;
bool initialized = false;

bool exists(const std::string &path)
{
    struct stat status {};
    return stat(path.c_str(), &status) == 0 && status.st_size > 0;
}

bool writeFile(const std::string &path, const void *data, size_t size)
{
    FILE *file = fopen(path.c_str(), "wb");
    if (!file) return false;
    const size_t written = fwrite(data, 1, size, file);
    const int closed = fclose(file);
    if (written == size && closed == 0) return true;
    unlink(path.c_str());
    return false;
}

bool writeText(const std::string &path, const std::string &value)
{
    return writeFile(path, value.data(), value.size());
}

void initialize()
{
    if (initialized) return;
    mkdir(root, 0775);
    DIR *directory = opendir(root);
    if (!directory) return;
    const auto pending = std::string(root) + "/pending";
    struct stat status {};
    if (stat(pending.c_str(), &status) == 0) removeFolder(pending.c_str(), tag);
    while (const auto *entry = readdir(directory)) {
        const std::string name = entry->d_name;
        if (name.size() != 15 || name[8] != '-' ||
            name.find_first_not_of("0123456789-") != std::string::npos) continue;
        const std::string base = std::string(root) + "/" + name;
        if (!exists(base + "/reading.json")) continue;
        captures.push_back(base);
        if (!exists(base + "/next.json")) waitingForNext.push_back(base);
    }
    closedir(directory);
    std::sort(captures.begin(), captures.end());
    initialized = true;
}

void prune()
{
    while (captures.size() > maxCaptures) {
        const auto oldest = captures.front();
        removeFolder(oldest.c_str(), tag);
        struct stat status {};
        if (stat(oldest.c_str(), &status) == 0) break;
        captures.erase(captures.begin());
        waitingForNext.erase(std::remove(waitingForNext.begin(), waitingForNext.end(), oldest),
                             waitingForNext.end());
    }
}

void saveImage(CImageBasis *image, const std::string &path)
{
    if (image && image->rgb_image) image->SaveToFile(path);
}

void saveRegions(ClassFlowCNNGeneral *flow, const std::string &folder,
                 const char *kind, cJSON *regions)
{
    if (!flow) return;
    const auto type = flow->getCNNType();
    for (int groupIndex = 0; groupIndex < flow->getNumberGENERAL(); ++groupIndex) {
        auto *group = flow->GetGENERAL(groupIndex);
        for (size_t index = 0; index < group->ROI.size(); ++index) {
            const auto *roi = group->ROI[index];
            if (!roi->image_org || !roi->image) continue;
            const auto stem = std::string(kind) + "-" + std::to_string(groupIndex) + "-" + std::to_string(index);
            const auto image = stem + ".jpg";
            const auto input = stem + "-input.jpg";
            saveImage(roi->image_org, folder + "/" + image);
            saveImage(roi->image, folder + "/" + input);
            auto *region = cJSON_CreateObject();
            cJSON_AddItemToArray(regions, region);
            cJSON_AddStringToObject(region, "group", group->name.c_str());
            cJSON_AddStringToObject(region, "name", roi->name.c_str());
            cJSON_AddStringToObject(region, "kind", kind);
            cJSON_AddStringToObject(region, "model", flow->getModelPath().c_str());
            const double prediction = type == Digit ? roi->result_klasse :
                roi->diagnostic_prediction >= 0 ? roi->diagnostic_prediction : roi->result_float;
            cJSON_AddNumberToObject(region, "prediction", prediction);
            if (type == DigitHyprid10 || type == DoubleHyprid10) {
                cJSON_AddBoolToObject(region, "model_rejected", roi->isReject);
            }
            if (exists(folder + "/" + image)) cJSON_AddStringToObject(region, "image", image.c_str());
            if (exists(folder + "/" + input)) cJSON_AddStringToObject(region, "input", input.c_str());
            cJSON_AddBoolToObject(region, "counterclockwise", roi->CCW);
            auto *bounds = cJSON_AddArrayToObject(region, "bounds_xywh");
            for (int value : {roi->posx, roi->posy, roi->deltax, roi->deltay}) {
                cJSON_AddItemToArray(bounds, cJSON_CreateNumber(value));
            }
        }
    }
}

void saveAlignment(ClassFlowAlignment *alignment, const std::string &folder, cJSON *record)
{
    if (!alignment) return;
    saveImage(alignment->GetAlignAndCutImage(), folder + "/aligned.jpg");
#ifdef ALGROI_LOAD_FROM_MEM_AS_JPG
    const auto *overlay = alignment->AlgROI;
    if (overlay && overlay->size > 0 && overlay->size <= sizeof(overlay->data)) {
        writeFile(folder + "/overlay.jpg", overlay->data, overlay->size);
    }
#endif
    auto *details = cJSON_AddObjectToObject(record, "alignment");
    cJSON_AddNumberToObject(details, "rotation", alignment->getInitialRotation());
    cJSON_AddBoolToObject(details, "flip", alignment->getInitialFlip());
    cJSON_AddNumberToObject(details, "algorithm", alignment->getReference(0).alignment_algo);
    auto *references = cJSON_AddArrayToObject(details, "references");
    if (alignment->getReference(0).alignment_algo == 3) return;
    for (int index = 0; index < 2; ++index) {
        const auto &ref = alignment->getReference(index);
        auto *item = cJSON_CreateObject();
        cJSON_AddItemToArray(references, item);
        cJSON_AddNumberToObject(item, "target_x", ref.target_x);
        cJSON_AddNumberToObject(item, "target_y", ref.target_y);
        cJSON_AddNumberToObject(item, "matched_x", ref.fastalg_x);
        cJSON_AddNumberToObject(item, "matched_y", ref.fastalg_y);
        cJSON_AddNumberToObject(item, "sad", ref.fastalg_SAD);
    }
}
}

namespace ReadingDiagnostics {
const char *capturePath() { return initialized ? rawPath : nullptr; }

void beginRound()
{
    initialize();
    if (initialized) unlink(rawPath);
}

void finishRound(const std::string &time, ClassFlowControll &flow,
                 ClassFlowAlignment *alignment, ClassFlowCNNGeneral *digits,
                 ClassFlowCNNGeneral *analog)
{
    if (!initialized) return;
    const auto &numbers = flow.getNumbers();
    const auto rejected = std::any_of(numbers.begin(), numbers.end(), [](const NumberPost *number) {
        return !number->ErrorMessageText.empty() && number->ErrorMessageText != "no error";
    });
    if (!rejected) {
        unlink(rawPath);
        const auto accepted = !numbers.empty() && std::all_of(numbers.begin(), numbers.end(), [](const NumberPost *number) {
            return number->ErrorMessageText == "no error" && !number->ReturnValue.empty();
        });
        if (accepted) {
            previousAccepted = flow.getJSON();
            const auto next = "{\"round\":\"" + time + "\",\"readings\":" + previousAccepted + "}";
            waitingForNext.erase(std::remove_if(waitingForNext.begin(), waitingForNext.end(), [&](const std::string &path) {
                const auto temporary = path + "/next.tmp";
                return writeText(temporary, next) && rename(temporary.c_str(), (path + "/next.json").c_str()) == 0;
            }), waitingForNext.end());
        }
        return;
    }

    const auto destination = std::string(root) + "/" + time;
    const auto folder = std::string(root) + "/pending";
    struct stat status {};
    if (stat(folder.c_str(), &status) == 0) removeFolder(folder.c_str(), tag);
    if (mkdir(folder.c_str(), 0775) != 0) return;
    rename(rawPath, (folder + "/raw.jpg").c_str());

    Json record(cJSON_CreateObject(), cJSON_Delete);
    if (!record) return;
    cJSON_AddStringToObject(record.get(), "round", time.c_str());
    cJSON_AddItemToObject(record.get(), "readings", cJSON_Parse(flow.getJSON().c_str()));
    if (!previousAccepted.empty()) {
        cJSON_AddItemToObject(record.get(), "previous", cJSON_Parse(previousAccepted.c_str()));
    }
    saveAlignment(alignment, folder, record.get());
    auto *regions = cJSON_AddArrayToObject(record.get(), "regions");
    saveRegions(digits, folder, "digit", regions);
    saveRegions(analog, folder, "analog", regions);

    std::unique_ptr<char, decltype(&cJSON_free)> serialized(cJSON_PrintUnformatted(record.get()), cJSON_free);
    if (serialized && writeText(folder + "/reading.json", serialized.get()) &&
        rename(folder.c_str(), destination.c_str()) == 0) {
        captures.push_back(destination);
        waitingForNext.push_back(destination);
        prune();
    } else {
        LogFile.WriteToFile(ESP_LOG_WARN, tag, "Could not save reading diagnostics");
        removeFolder(folder.c_str(), tag);
    }
}
}
