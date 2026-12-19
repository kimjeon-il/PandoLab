#pragma once
#include <pandolab/projectcodec.h>
#include <pandolab/selection.h>
#include <pandolab/webstorage.h>
#include <array>
#include <map>
#include <memory>

namespace pandolab {
struct SelectionCatalogEntry {SelectionRef ref; std::optional<std::string> logicalId; std::vector<std::string> sourceIds;};
struct DocumentSessionState {
    std::uint32_t epoch = 0, stateRevision = 0;
    std::uint64_t revision = 0;
    std::string timelineCursor;
    std::uint64_t presentationRevision = 0;
};
struct GeometryResourceAdmission {
    std::vector<GeometryRef> admitted, evicted;
};
// Immutable source handles are session-local and never reused after release.
struct TemporalSourceReceipt {
    std::uint32_t sourceId = 0;
    std::string sourceMonth, fingerprint;
    bool reused = false;
};
struct TemporalCandidateReceipt {
    std::uint32_t candidateId = 0, sourceId = 0, expectedEpoch = 0;
    std::string targetMonth, sourceFingerprint, worldSha256;
    std::size_t resolvedEntityCount = 0;
    bool reused = false;
};
// The budget measures declared decoded bytes; it is not native heap usage.
constexpr std::size_t TEMPORAL_SOURCE_MAX_ENTRIES = 2;
constexpr std::uint64_t TEMPORAL_SOURCE_MAX_DECODED_BYTES = 64ull*1024*1024;
// The WASM document owner uses the canonical read-only Project.
// Session snapshots share the immutable document.
class DocumentSession {
public:
    explicit DocumentSession(projectcodec::PlatformPorts, std::uint64_t resourceBudget = 64ull*1024*1024, bool referenceOnlyGeometry = false);
    DocumentSessionState documentLoad(const std::string& currentWebJson, const std::string& currentMonth);
    std::string documentSnapshot() const;
    TemporalSourceReceipt temporalSourcePrepare(const projectcodec::WebStorageAssetSource&,
        const std::string& dataRevision, const std::string& manifestSha256, std::uint32_t expectedEpoch);
    bool temporalSourceRelease(std::uint32_t sourceId, std::uint32_t expectedEpoch);
    TemporalCandidateReceipt temporalCandidatePrepare(std::uint32_t sourceId,
        const std::string& targetMonth, const std::string& sourceFingerprint,
        std::uint32_t expectedEpoch,
        std::optional<codecjson::Value> setup = std::nullopt, const std::string& documentId = {});
    DocumentSessionState temporalCandidateAdopt(std::uint32_t candidateId,
        std::uint32_t sourceId, const std::string& targetMonth,
        const std::string& sourceFingerprint, const std::string& worldSha256,
        std::uint32_t replacementId, std::uint32_t expectedEpoch);
    bool temporalCandidateDiscard(std::uint32_t candidateId, std::uint32_t expectedEpoch);
    std::uint32_t captureReplacement(std::uint32_t expectedEpoch);
    DocumentSessionState rollbackReplacement(std::uint32_t checkpointId, std::uint32_t expectedEpoch);
    bool releaseReplacement(std::uint32_t checkpointId);
    DocumentSessionState projectState() const;
    const Project& project() const { return project_; }
    bool presentationCatalogLoad(PresentationCatalog, std::uint32_t expectedEpoch);
    ResolvedWorld resolveWorld(const std::string& month) const;
    std::shared_ptr<const ResolvedWorld> resolveWorldShared(const std::string& month) const;
    GeometryResourceAdmission admitGeometryResources(const std::vector<std::pair<GeometryRef, std::string>>&, std::uint32_t expectedEpoch, const std::string& targetMonth = {});
    bool setTimelineCursor(const std::string& month, std::uint32_t expectedEpoch, std::shared_ptr<const ResolvedWorld>* resolvedForResponse = nullptr, std::vector<GeometryRef>* evictedResources = nullptr);
    SelectionState& selection() { return selection_; }
    const SelectionState& selection() const { return selection_; }
    bool selectionCatalogLoad(const std::string& domain, const std::vector<SelectionCatalogEntry>&, std::uint32_t expectedEpoch);
    void requireEpoch(std::uint32_t expectedEpoch) const;
    bool selectionRefExists(const SelectionRef&) const;
private:
    struct Replacement {
        ProjectReplacementState project;
        SelectionState selection;
        std::map<SelectionRef, std::optional<std::string>> externalSelectionRefs;
        bool builtin;
        std::uint32_t stateRevision;
    };
    void requireLoaded() const;
    void clearTemporalSources() noexcept;
    void clearTemporalCandidate() noexcept;
    Project project_;
    bool referenceOnlyGeometry_ = false;
    SelectionState selection_;
    std::map<SelectionRef, std::optional<std::string>> externalSelectionRefs_;
    bool builtin_ = false;
    struct TemporalSourceEntry {
        std::array<std::string, 8> identity;
        projectcodec::VerifiedWorldSource source;
        std::uint64_t declaredDecodedBytes = 0, access = 0;
    };
    std::map<std::uint32_t, TemporalSourceEntry> temporalSources_;
    std::uint32_t temporalSourceSequence_ = 0;
    std::uint64_t temporalSourceBytes_ = 0, temporalSourceAccess_ = 0;
    struct TemporalCandidateEntry {
        TemporalCandidateReceipt receipt;
        Project project;
        std::shared_ptr<const ResolvedWorld> world;
        std::string preparedSetupKey, preparedDocumentId;
        bool adoptionReady = false;
    };
    std::unique_ptr<TemporalCandidateEntry> temporalCandidate_;
    std::uint32_t temporalCandidateSequence_ = 0;
    projectcodec::PlatformPorts ports_;
    std::uint64_t geometryCacheBudget_;
    std::uint32_t epoch_ = 0, stateRevision_ = 0, sourceEpoch_ = 0;
    bool loaded_ = false;
    std::optional<Replacement> replacement_;
    std::uint32_t replacementSequence_ = 0, replacementId_ = 0;
};
}
