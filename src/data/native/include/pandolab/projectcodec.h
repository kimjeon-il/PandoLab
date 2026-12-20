#pragma once
#include <pandolab/project.h>
#include <pandolab/losslessjson.h>
#include <functional>
#include <string>

namespace pandolab::projectcodec {
inline constexpr int ProjectVersion = 16;
inline constexpr int TerritorialIdentityVersion = 7;
struct PlatformPorts {
    // Required synchronous boundary. It throws on invalid media and never
    // rewrites the supplied data URL; Qt and Web retain their own media checks.
    std::function<void(const std::string&)> validateFlagDataUrl;
    bool preserveWebAnnotations = false;
    codecjson::ParsedTextPolicy parsedTextPolicy = codecjson::ParsedTextPolicy::PreserveUtf16;
};
codecjson::Value validateProjectSetup(const codecjson::Value&);
void requireNavigationMonth(const codecjson::Value&, const std::string&);
std::string restoredTimelineMonth(const ProjectDocument&);
ProjectDocument decodeWeb(const std::string&, const PlatformPorts&);
ProjectDocument decodeWebValue(const codecjson::Value&, const PlatformPorts&);
ProjectDocument decodeBuiltinSourceValue(const codecjson::Value&, const PlatformPorts&, TimelineRecords*);
Geometry decodeGeometryResource(const GeometryResource&, const std::string&);
std::string webSnapshot(const ProjectSnapshot&, bool includeGeometryResources = false, bool includeTimeline = true);
std::string geometrySha256(const Geometry&);
std::string sha256Bytes(const std::string&);
bool isWebContentId(const std::string&);
codecjson::Value normalizeWebSourceProvenance(const codecjson::Value&, const std::string& defaultKind = "unsupported");
SourceProvenance readWebSourceProvenance(const codecjson::Value&, const std::string& defaultKind = "unsupported");
std::uint32_t readWebColor(const codecjson::Value&);
Geometry readWebGeometry(const codecjson::Value&);
codecjson::Value webGeometryValue(const Geometry&);
codecjson::Value normalizeWebTerritorialStoredIdentity(const codecjson::Value&);
}
