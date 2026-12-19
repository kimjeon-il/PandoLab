#pragma once
#include <pandolab/projectcodec.h>
#include <memory>
#include <vector>

namespace pandolab::projectcodec {
struct WebStorageAssetSource {
    std::vector<std::uint8_t> sourceBytes;
    std::string encoding = "gzip", baseDataset, sourceMonth, fingerprint;
    std::uint64_t compressedBytes = 0, decodedBytes = 0;
};
struct VerifiedWorldSource {
    std::string fingerprint, sourceMonth;
    std::shared_ptr<const ProjectDocument> document;
};
VerifiedWorldSource admitWebStorageAssetBaseline(const ProjectSnapshot&, const WebStorageAssetSource&, const PlatformPorts&, bool requireGeometry);
ProjectDocument decodeWebStorage(const std::string&, const PlatformPorts&);
}
