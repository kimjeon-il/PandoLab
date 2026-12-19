#pragma once
#include <pandolab/document.h>
#include <functional>
#include <optional>
#include <variant>
#include <pandolab/timeline-resolver.h>
#include <string>
#include <memory>
#include <vector>
#include <utility>
#include <set>
#include <array>

namespace pandolab {

namespace detail { struct DocumentState; }
class Project;
class ProjectReplacementState {
    friend class Project;
    struct Data;
    std::shared_ptr<const Data> data_;
};
class ProjectSnapshot {
public:
    const std::string& instanceId() const { return instanceId_; }
    std::uint64_t revision() const { return revision_; }
    const std::string& timelineMonth() const noexcept { return timelineMonth_; }
    const ProjectDocument& document() const noexcept;
    const DocumentIndex& index() const noexcept;
    bool matches(const Project&) const noexcept;
private:
    friend class Project;
    ProjectSnapshot(std::shared_ptr<const detail::DocumentState> state, std::string instanceId, std::uint64_t revision,
                    std::string timelineMonth = {})
        : state_(std::move(state)), instanceId_(std::move(instanceId)), revision_(revision), timelineMonth_(std::move(timelineMonth)) {}
    std::shared_ptr<const detail::DocumentState> state_;
    std::string instanceId_;
    std::uint64_t revision_;
    std::string timelineMonth_;
};

class Project {
public:
    const std::string& timelineCursor() const noexcept { return timelineCursor_; }
    // Session month only: no content revision, dirty bit or history entry.
    bool setTimelineCursor(const std::string& month, std::shared_ptr<const ResolvedWorld> resolved = nullptr,
        std::vector<GeometryRef>* evictedResources = nullptr, std::uint64_t resourceBudget = 64ull*1024*1024);
    // A borrowed, immutable result remains valid across later cache lookups.
    std::shared_ptr<const ResolvedWorld> resolveWorldShared(const std::string& month) const;
    std::uint64_t presentationRevision() const noexcept { return presentationRevision_; }
    explicit Project(bool referenceOnlyGeometry = false);
    ProjectSnapshot snapshot() const { return {state_, instanceId_, revision_, timelineCursor_}; }
    const std::string& instanceId() const { return instanceId_; }
    std::uint64_t revision() const { return revision_; }
    Project(const Project&) = delete;
    Project& operator = (const Project&) = delete;
    Project(Project&&) noexcept = default;
    Project& operator = (Project&&) noexcept = default;
    static void validate(const ProjectDocument& document);
    void replace(ProjectDocument document);
    const ProjectDocument& document() const noexcept;
    const DocumentIndex& index() const noexcept;
    bool hasActiveObject(const ObjectRef&) const noexcept;
    ProjectReplacementState captureReplacement() const;
    void restoreReplacement(const ProjectReplacementState&);
private:
    friend class DocumentSession;
    void admitPresentation(ProjectDocument, bool advanceRevision = true);
    void admitGeometryResources(GeometryStore);
    std::set<GeometryRef> protectedGeometryResources(const ResolvedWorld* current, const ResolvedWorld* target = nullptr) const;
    std::shared_ptr<const ResolvedWorld> resolveTimelineMetadata(const std::string&) const;
    // Capture snapshots and mutate Project only on the owner thread.
    // Workers may prepare against ProjectSnapshot, never against live Project.
    std::shared_ptr<const detail::DocumentState> state_;
    std::shared_ptr<const ResolvedWorld> activeWorld_;
    // Rebuilt only when the authoritative document snapshot changes, never
    // for a cursor-only transition. The source pin prevents address reuse.
    mutable std::weak_ptr<const detail::DocumentState> preparedTimelineSource_;
    mutable std::shared_ptr<const PreparedTimelineWorld> preparedTimeline_;
    // The displayed month and recent target months share immutable results.
    // Keep the displayed month when speculative preparation fills the cache.
    mutable std::array<std::shared_ptr<const ResolvedWorld>, 4> resolvedTimeline_{};
    GeometryResourceCache resourceCache_;
    bool referenceOnlyGeometry_ = false;
    std::string instanceId_;
    std::uint64_t revision_ = 0;
    std::uint64_t presentationRevision_ = 0;
    std::string timelineCursor_;
};
} // namespace pandolab
