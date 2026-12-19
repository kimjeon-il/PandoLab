#include <pandolab/project.h>
#include <pandolab/projectcodec.h>
#include "documentstate.h"
#include <pandolab/losslessjson.h>
#include <algorithm>
#include <atomic>
#include <cctype>
#include <limits>
#include <stdexcept>
#include <type_traits>

namespace pandolab {
namespace {
std::string nextInstanceId()
{
    // Process-local session identity, deliberately not persisted in a document.
    static std::atomic<std::uint64_t> counter{0};
    auto value = counter.load(std::memory_order_relaxed);
    do {
        if (value == std::numeric_limits<std::uint64_t>::max())
            throw std::overflow_error("PROJECT_INSTANCE_OVERFLOW");
    } while (!counter.compare_exchange_weak(value, value + 1, std::memory_order_relaxed));
    return "project-session-" + std::to_string(value + 1);
}
bool sameTimelineRecords(const TimelineRecords& a, const TimelineRecords& b) {
    const auto validity = [](const Validity& x, const Validity& y) {return x.from==y.from&&x.to==y.to;};
    const auto rows = [](const auto& x, const auto& y, const auto& equal) {
        return x.size()==y.size()&&std::equal(x.begin(), x.end(), y.begin(), equal);
    };
    return a.schemaVersion==b.schemaVersion
        &&rows(a.lifetimes, b.lifetimes, [&](const auto& x, const auto& y) {
            return x.id==y.id&&x.objectRef==y.objectRef&&validity(x.validity, y.validity);})
        &&rows(a.geometryBindings, b.geometryBindings, [&](const auto& x, const auto& y) {
            return x.id==y.id&&x.objectRef==y.objectRef&&validity(x.validity, y.validity)
                &&x.geometryRef==y.geometryRef&&x.rendering==y.rendering;})
        &&rows(a.parentRelations, b.parentRelations, [&](const auto& x, const auto& y) {
            return x.id==y.id&&x.objectRef==y.objectRef&&validity(x.validity, y.validity)
                &&x.parentId==y.parentId&&x.coverageMode==y.coverageMode;})
        &&rows(a.propertyBindings, b.propertyBindings, [&](const auto& x, const auto& y) {
            return x.id==y.id&&x.objectRef==y.objectRef&&validity(x.validity, y.validity)
                &&x.property==y.property&&x.value==y.value;});
}
bool sameTimelineCatalog(const ProjectDocument& a, const ProjectDocument& b) {
    const auto x = timelineEntityCatalog(a), y = timelineEntityCatalog(b);
    return x.size()==y.size()&&std::equal(x.begin(), x.end(), y.begin(), [](const auto& left, const auto& right) {
        return left.objectRef==right.objectRef&&left.entityKind==right.entityKind;
    });
}
}
struct ProjectReplacementState::Data {
    std::shared_ptr<const detail::DocumentState> state;
    std::shared_ptr<const ResolvedWorld> view;
    std::string instanceId, month;
    std::uint64_t revision, presentationRevision;
};
ProjectReplacementState Project::captureReplacement() const {
    ProjectReplacementState result; result.data_ = std::make_shared<const ProjectReplacementState::Data>(ProjectReplacementState::Data{
        state_, activeWorld_, instanceId_, timelineCursor_, revision_, presentationRevision_}); return result;
}
void Project::restoreReplacement(const ProjectReplacementState& checkpoint) {
    if (!checkpoint.data_)throw std::invalid_argument("CORE_REPLACEMENT_ABSENT"); const auto& data = *checkpoint.data_;
    auto instance = data.instanceId, month = data.month;
    state_ = data.state; activeWorld_ = data.view; instanceId_.swap(instance); timelineCursor_.swap(month);
    resourceCache_ = {};
    revision_ = data.revision; presentationRevision_ = data.presentationRevision;
}
void Project::admitPresentation(ProjectDocument document, bool advanceRevision) {
    if (advanceRevision&&presentationRevision_==std::numeric_limits<std::uint64_t>::max())throw std::overflow_error("PROJECT_REVISION_OVERFLOW");
    auto next = std::make_shared<const detail::DocumentState>(std::move(document), referenceOnlyGeometry_);
    if (!sameTimelineRecords(state_->document.timelineRecords, next->document.timelineRecords)
        || !sameTimelineCatalog(state_->document, next->document))
        throw TimelineError("STALE_REVISION","Presentation changed timeline inputs.");
    const bool reuse = preparedTimeline_ && preparedTimelineSource_.lock()==state_;
    state_ = std::move(next);
    if (reuse) preparedTimelineSource_ = state_;
    if (advanceRevision)++presentationRevision_;
}
Project::Project(bool referenceOnlyGeometry) : state_(std::make_shared<const detail::DocumentState>()), referenceOnlyGeometry_(referenceOnlyGeometry), instanceId_(nextInstanceId()) {}
void Project::validate(const ProjectDocument& document) { (void)validateDocument(document); }
void Project::replace(ProjectDocument document)
{
    auto next = std::make_shared<const detail::DocumentState>(std::move(document), referenceOnlyGeometry_);
    auto identity = nextInstanceId();
    // No allocation or validation after this point: replace is all-or-nothing.
    state_ = std::move(next); activeWorld_.reset(); instanceId_.swap(identity);
    resourceCache_ = {};
    revision_ = 0; presentationRevision_ = 0;
    timelineCursor_.clear();
}
bool Project::setTimelineCursor(const std::string& month, std::shared_ptr<const ResolvedWorld> resolved, std::vector<GeometryRef>* evictedResources, std::uint64_t resourceBudget) {
    const auto header = codecjson::parse(document().exchangeMetadata); if (header.object.count("projectSetup"))projectcodec::requireNavigationMonth(header.object.at("projectSetup"), month);
    std::string next;
    if (!month.empty()) {
        const auto parsed = parseTemporal(month);
        if (parsed.precision!="month")throw std::invalid_argument("INVALID_TIMELINE_CURSOR: month precision required");
        next = parsed.canonical;
    }
    if (resolved && resolved->month!=next)
        throw TimelineError("STALE_REVISION","Resolved month differs from cursor.");
    if (!resolved && !next.empty() && !state_->staticTimeline) resolved = resolveWorldShared(next);
    const auto* target = resolved.get();
    auto nextState = state_;
    std::vector<GeometryRef> evicted;
    if (evictedResources&&target&&!document().geometries.resources().empty()) {
        evicted = document().geometries.resourceCacheEvictions(protectedGeometryResources(target), resourceCache_, resourceBudget);
        if (!evicted.empty()) {
            auto candidate = document(); candidate.geometries.evictResources(evicted);
            nextState = std::make_shared<const detail::DocumentState>(std::move(candidate), *state_, detail::DocumentState::VerifiedResources{}, referenceOnlyGeometry_);
        }
    }
    if (next==timelineCursor_&&nextState==state_) {
        return false;
    }
    const bool reuse = preparedTimeline_&&preparedTimelineSource_.lock()==state_;
    const bool changed = next!=timelineCursor_;
    state_ = std::move(nextState); activeWorld_ = std::move(resolved);
    if (reuse)preparedTimelineSource_ = state_;
    if (evictedResources)*evictedResources = std::move(evicted);
    timelineCursor_.swap(next);
    return changed;
}
std::shared_ptr<const ResolvedWorld> Project::resolveTimelineMetadata(const std::string& month) const {
    const auto& d = document();
    const bool reuse = preparedTimelineSource_.lock()==state_&&preparedTimeline_;
    if (reuse)for (std::size_t i = 0; i<resolvedTimeline_.size(); ++i) {
        if (resolvedTimeline_[i]&&resolvedTimeline_[i]->month==month) {
            auto found = resolvedTimeline_[i];
            for (; i>0; --i)resolvedTimeline_[i] = std::move(resolvedTimeline_[i-1]);
            resolvedTimeline_[0] = found;
            return found;
        }
    }
    const auto requested = parseTemporal(month);
    if (requested.precision!="month"||requested.canonical!=month)
        throw TimelineError("PL-TEMPORAL-001","World queries require a canonical month.");
    if (!reuse) {
        preparedTimeline_ = std::make_shared<const PreparedTimelineWorld>(d.timelineRecords,
            TimelineValidationContext{timelineEntityCatalog(d),
                [&](const ObjectRef&, const GeometryRef& ref) {return d.geometries.type(ref);}});
        preparedTimelineSource_ = state_;
        resolvedTimeline_ = {};
    }
    // Only cached worlds from the same immutable prepared source may be
    // used as an incremental base. Replacing that source clears all slots.
    const ResolvedWorld* nearest = nullptr;
    if (reuse) {
        const auto monthIndex = [](const TemporalValue& value)->std::int64_t {
            return static_cast<std::int64_t>(value.year>0?value.year-1:value.year)*12+value.month.value_or(1)-1;
        };
        const auto wanted = monthIndex(requested);
        const auto interval = preparedTimeline_->intervalId(temporalMonthEnd(month).endKey);
        auto distance = std::numeric_limits<std::size_t>::max();
        auto calendarDistance = std::numeric_limits<std::int64_t>::max();
        for (const auto& candidate:resolvedTimeline_)if (candidate) {
            const auto prior = candidate->projection->intervalId;
            const auto eventDistance = interval>prior?interval-prior:prior-interval;
            const auto difference = monthIndex(parseTemporal(candidate->month))-wanted;
            const auto absolute = difference<0?-difference:difference;
            if (eventDistance<distance||(eventDistance==distance&&absolute<calendarDistance)) {
                distance = eventDistance; calendarDistance = absolute; nearest = candidate.get();
            }
        }
    }
    auto resolved = std::make_shared<const ResolvedWorld>(preparedTimeline_->resolve(month, nearest));
    std::size_t slot = resolvedTimeline_.size()-1;
    while (slot>0&&resolvedTimeline_[slot]&&resolvedTimeline_[slot]->month==timelineCursor_)--slot;
    for (; slot>0; --slot)resolvedTimeline_[slot] = std::move(resolvedTimeline_[slot-1]);
    resolvedTimeline_[0] = resolved;
    return resolved;
}
std::shared_ptr<const ResolvedWorld> Project::resolveWorldShared(const std::string& month) const {
    const auto world = resolveTimelineMetadata(month);
    if (!referenceOnlyGeometry_)document().geometries.requireReady(world->requiredGeometries());
    return world;
}
std::set<GeometryRef> Project::protectedGeometryResources(const ResolvedWorld* current, const ResolvedWorld* target) const {
    std::set<GeometryRef> refs;
    if (!referenceOnlyGeometry_)
        for (const auto* world:{current, target})if (world)refs.insert(world->requiredGeometries().begin(), world->requiredGeometries().end());
    // Non-temporal content and opaque dependencies cannot be reconstructed
    // from a month resolver. Keep their original resource allocations.
    for (const auto& [ref, users]:index().geometryUsers)
        for (const auto& owner:users)if (owner.domain!="territorial"&&owner.domain!="hydro") {refs.insert(ref); break;}
    if (document().geometryProvenance.opaqueUncertain)
        for (const auto& [ref, resource]:document().geometries.resources())refs.insert(ref);
    return refs;
}
void Project::admitGeometryResources(GeometryStore resources) {
    auto candidate = document(); candidate.geometries = std::move(resources);
    auto next = std::make_shared<const detail::DocumentState>(std::move(candidate), *state_, detail::DocumentState::VerifiedResources{}, referenceOnlyGeometry_);
    const bool reuse = preparedTimeline_&&preparedTimelineSource_.lock()==state_;
    state_ = std::move(next);
    if (reuse)preparedTimelineSource_ = state_;
}
const ProjectDocument& Project::document() const noexcept { return state_->document; }
const DocumentIndex& Project::index() const noexcept { return state_->index; }
bool Project::hasActiveObject(const ObjectRef& ref) const noexcept {
    if (!index().objects.count(ref)) return false;
    return !activeWorld_ || (ref.domain!="territorial" && ref.domain!="hydro") || activeWorld_->find(ref);
}
} // namespace pandolab
