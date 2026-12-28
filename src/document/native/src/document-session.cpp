#include <pandolab/document-session.h>
#include <limits>
#include <algorithm>
#include <pandolab/webtext.h>
#include <cmath>

namespace pandolab {
namespace {
// Domain-separated, length-delimited checksum of the actual C++ resolver
// result. Source SHA-256 independently pins every full geometry and property
// record; this small receipt never substitutes for the canonical resolver.
std::string temporalWorldSha256(const ResolvedWorld& world) {
    std::string bytes;
    bytes.reserve(world.entities().size()*180);
    const auto append = [&](const std::string& value) {
        bytes+=std::to_string(value.size()); bytes+=':'; bytes+=value;
    };
    const auto opt = [&](const std::optional<std::string>& value) {
        append(value?"1":"0"); if (value)append(*value);
    };
    append("pando-core-temporal-world-v1");
    append(world.month);
    append(std::to_string(world.entities().size()));
    for (const auto& row:world.entities()) {
        append(row.objectRef.domain); append(row.objectRef.id);
        // Empty IDs are reserved: no geometry binding in this period.
        append(row.geometryRef?row.geometryRef->id:"");
        append(row.geometryRef?std::to_string(row.geometryRef->version):"");
        append(row.rendering); append(row.parentId); append(row.coverageMode); append(row.rootId);
        append(std::to_string(row.ancestors.size()));
        for (const auto& parent:row.ancestors)append(parent);
        opt(row.validity.from); opt(row.validity.to);
        append(std::to_string(row.properties().size()));
        for (const auto& [key, value]:row.properties()) {append(key); append(value);}
    }
    return projectcodec::sha256Bytes(bytes);
}
} // namespace

DocumentSession::DocumentSession(projectcodec::PlatformPorts ports, std::uint64_t resourceBudget, bool referenceOnlyGeometry)
    :project_(referenceOnlyGeometry), referenceOnlyGeometry_(referenceOnlyGeometry), ports_(std::move(ports)), geometryCacheBudget_(resourceBudget) {
    if (!ports_.validateFlagDataUrl)throw std::invalid_argument("CODEC_PLATFORM_REQUIRED: flag validator");
}
void DocumentSession::requireLoaded() const {
    if (!loaded_)throw std::invalid_argument("CORE_SESSION_UNLOADED: Load a document first.");
}
void DocumentSession::clearTemporalCandidate() noexcept { temporalCandidate_.reset(); }
void DocumentSession::clearTemporalSources() noexcept {
    clearTemporalCandidate();
    temporalSources_.clear();
    temporalSourceBytes_ = 0;
}
TemporalSourceReceipt DocumentSession::temporalSourcePrepare(const projectcodec::WebStorageAssetSource& source,
    const std::string& dataRevision, const std::string& manifestSha256, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch);
    const bool validSha = manifestSha256.size()==64&&
        manifestSha256.find_first_not_of("0123456789abcdef")==std::string::npos;
    if (dataRevision.empty()||dataRevision.size()>128||!validSha)
        throw TimelineError("CORE_TEMPORAL_SOURCE_PIN","A pinned data revision and 64-digit manifest SHA-256 are required.");
    if (source.decodedBytes==0||source.decodedBytes>TEMPORAL_SOURCE_MAX_DECODED_BYTES)
        throw TimelineError("CORE_TEMPORAL_SOURCE_BUDGET","Immutable source exceeds the bounded decoded-byte budget.");
    if (source.compressedBytes==0||source.compressedBytes>256ull*1024*1024
        ||source.sourceBytes.size()!=source.compressedBytes)
        throw TimelineError("PL-SCHEMA-BASE","Immutable source byte counts are invalid.");
    const std::array<std::string, 8> identity{source.baseDataset, dataRevision, manifestSha256,
        source.sourceMonth, source.fingerprint, source.encoding,
        std::to_string(source.compressedBytes), std::to_string(source.decodedBytes)};
    for (auto& [id, entry]:temporalSources_)if (entry.identity==identity) {
        // Never trust metadata alone on a cache hit: a caller can reuse a pin
        // while passing corrupt bytes. Re-hashing avoids a second typed parse.
        const std::string actual(reinterpret_cast<const char*>(source.sourceBytes.data()), source.sourceBytes.size());
        if (projectcodec::sha256Bytes(actual)!=source.fingerprint)
            throw TimelineError("PL-SCHEMA-BASE","Immutable source bytes do not match the claimed fingerprint.");
        entry.access = ++temporalSourceAccess_;
        return {id, entry.source.sourceMonth, entry.source.fingerprint, true};
    }
    if (temporalSourceSequence_==std::numeric_limits<std::uint32_t>::max())
        throw std::overflow_error("CORE_TEMPORAL_SOURCE_OVERFLOW");
    // Validates exact compressed bytes, hash, codec, source month, typed
    // document, geometry and provenance using the current C++ source codec.
    // The active document and selection change only when this candidate is adopted.
    auto baseline = projectcodec::admitWebStorageAssetBaseline(project_.snapshot(), source, ports_, !referenceOnlyGeometry_);
    const auto newId = temporalSourceSequence_+1;
    while (!temporalSources_.empty() &&
        (temporalSources_.size()>=TEMPORAL_SOURCE_MAX_ENTRIES ||
          temporalSourceBytes_>TEMPORAL_SOURCE_MAX_DECODED_BYTES-source.decodedBytes)) {
        auto oldest = std::min_element(temporalSources_.begin(), temporalSources_.end(),
            [](const auto& left, const auto& right) {return left.second.access<right.second.access;});
        temporalSourceBytes_-=oldest->second.declaredDecodedBytes;
        if (temporalCandidate_&&temporalCandidate_->receipt.sourceId==oldest->first)
            clearTemporalCandidate();
        temporalSources_.erase(oldest);
    }
    temporalSources_.emplace(newId, TemporalSourceEntry{identity, std::move(baseline),
        source.decodedBytes, ++temporalSourceAccess_});
    temporalSourceSequence_ = newId;
    temporalSourceBytes_+=source.decodedBytes;
    const auto& admitted = temporalSources_.at(newId).source;
    return {newId, admitted.sourceMonth, admitted.fingerprint, false};
}
bool DocumentSession::temporalSourceRelease(std::uint32_t id, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch);
    const auto found = temporalSources_.find(id);
    if (found==temporalSources_.end())return false;
    temporalSourceBytes_-=found->second.declaredDecodedBytes;
    if (temporalCandidate_&&temporalCandidate_->receipt.sourceId==id)clearTemporalCandidate();
    temporalSources_.erase(found);
    return true;
}
TemporalCandidateReceipt DocumentSession::temporalCandidatePrepare(
    std::uint32_t sourceId, const std::string& targetMonth,
    const std::string& sourceFingerprint, std::uint32_t expectedEpoch,
    std::optional<codecjson::Value> setup, const std::string& documentId) {
    requireEpoch(expectedEpoch);
    const auto found = temporalSources_.find(sourceId);
    if (found==temporalSources_.end()||!found->second.source.project)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_SOURCE","The verified immutable temporal source is absent.");
    const auto& source = found->second.source;
    if (sourceFingerprint!=source.fingerprint)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_PIN","The temporal candidate source fingerprint changed.");
    const auto date = parseTemporal(targetMonth);
    if (date.precision!="month"||date.canonical!=targetMonth||source.sourceMonth!=targetMonth)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_MONTH","Candidate month must match its exact stored source month.");
    if (setup.has_value()!=!documentId.empty())
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_SETUP","A prepared builtin setup and document ID must be supplied together.");
    codecjson::Value verifiedSetup;
    std::string setupKey;
    if (setup) {
        verifiedSetup = projectcodec::validateProjectSetup(*setup);
        if (verifiedSetup.object.at("sourceMode").string!="builtin"
            ||verifiedSetup.object.at("initialMonth").string!=targetMonth)
            throw TimelineError("CORE_TEMPORAL_CANDIDATE_SETUP","The builtin project setup must match the exact candidate month.");
        setupKey = verifiedSetup.encode();
    }
    const bool transition = setup&&documentId==project_.document().documentId;
    if (transition) {
        const auto header = codecjson::parse(project_.document().exchangeMetadata);
        const auto activeSetup = header.object.find("projectSetup");
        if (!builtin_
            ||activeSetup==header.object.end()||activeSetup->second.kind!=codecjson::Value::Object
            ||!activeSetup->second.object.count("sourceMode")
            ||activeSetup->second.object.at("sourceMode").string!="builtin")
            throw TimelineError("CORE_BUILTIN_TRANSITION","A clean active builtin Viewer source is required for identity-preserving transition.");
    }
    if (temporalCandidate_&&temporalCandidate_->receipt.sourceId==sourceId
        &&temporalCandidate_->receipt.expectedEpoch==expectedEpoch
        &&temporalCandidate_->receipt.sourceFingerprint==sourceFingerprint
        &&temporalCandidate_->receipt.targetMonth==targetMonth
        &&temporalCandidate_->preparedSetupKey==setupKey
        &&temporalCandidate_->preparedDocumentId==documentId) {
        auto receipt = temporalCandidate_->receipt;
        receipt.reused = true;
        return receipt;
    }
    // A newer request invalidates an earlier candidate even if its C++
    // validation or world projection subsequently fails.
    clearTemporalCandidate();
    if (temporalCandidateSequence_==std::numeric_limits<std::uint32_t>::max())
        throw std::overflow_error("CORE_TEMPORAL_CANDIDATE_OVERFLOW");
    auto staged = std::make_unique<TemporalCandidateEntry>();
    staged->project = Project(referenceOnlyGeometry_);
    // Prepare the *final* document and all expensive Core projections before
    // the replacement capsule is acquired.
    const auto& baseline = source.project->document();
    if (!setup || (documentId==baseline.documentId &&
        codecjson::parse(baseline.exchangeMetadata).object.at("projectSetup").encode()==setupKey)) {
        staged->project.state_ = source.project->state_;
    } else {
        auto document = baseline;
        GeometryProvenanceCodecAccess::setProjectSetupMetadata(document, verifiedSetup);
        document.documentId = documentId;
        staged->project.replace(std::move(document));
    }
    staged->world = staged->project.resolveWorldShared(targetMonth);
    staged->project.setTimelineCursor(targetMonth, staged->world);
    if (transition) {
        for (const auto& [ref, resource]:staged->project.document().geometries.resources()) {
            const auto& prior = project_.document().geometries.resources();
            const auto found = prior.find(ref);
            if (found!=prior.end()&&(found->second.type!=resource.type||found->second.contentSha256!=resource.contentSha256||found->second.decodedBytes!=resource.decodedBytes))
                throw TimelineError("CORE_BUILTIN_GEOMETRY_VERSION","A temporal source cannot rewrite an immutable resource declaration.");
        }
        for (const auto& [ref, shape]:staged->project.document().geometries.versions()) {
            const auto previous = project_.document().geometries.get(ref);
            if (previous&&previous!=shape&&!sameGeometryValue(*previous, *shape))
                throw TimelineError("CORE_BUILTIN_GEOMETRY_VERSION","A temporal source cannot rewrite an immutable geometry version.");
        }
    }
    staged->preparedSetupKey = setupKey;
    staged->preparedDocumentId = documentId;
    staged->adoptionReady = setup.has_value();
    const auto sha = temporalWorldSha256(*staged->world);
    const auto candidateId = temporalCandidateSequence_+1;
    staged->receipt = {candidateId, sourceId, expectedEpoch, targetMonth,
        sourceFingerprint, sha, staged->world->entities().size(), false};
    temporalCandidate_ = std::move(staged);
    temporalCandidateSequence_ = candidateId;
    return temporalCandidate_->receipt;
}
bool DocumentSession::temporalCandidateDiscard(std::uint32_t candidateId, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch);
    if (!temporalCandidate_||temporalCandidate_->receipt.candidateId!=candidateId)return false;
    clearTemporalCandidate();
    return true;
}
DocumentSessionState DocumentSession::temporalCandidateAdopt(
    std::uint32_t candidateId, std::uint32_t sourceId, const std::string& targetMonth,
    const std::string& sourceFingerprint, const std::string& worldSha256,
    std::uint32_t replacementId, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch);
    // Validate the *same* capsule that ProjectDomain already owns, before
    // changing any state. A missing or superseded capsule never commits.
    if (!replacement_||replacementId==0||replacementId!=replacementId_)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_CAPSULE","The current Core replacement checkpoint is required.");
    if (!temporalCandidate_||!temporalCandidate_->adoptionReady
        ||candidateId==0||candidateId!=temporalCandidate_->receipt.candidateId
        ||expectedEpoch!=temporalCandidate_->receipt.expectedEpoch)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_STALE","A prepared builtin temporal candidate is required.");
    const auto& receipt = temporalCandidate_->receipt;
    if (sourceId!=receipt.sourceId||targetMonth!=receipt.targetMonth
        ||sourceFingerprint!=receipt.sourceFingerprint||worldSha256!=receipt.worldSha256)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_PIN","The requested temporal candidate receipt differs from its prepared Core source.");
    const auto found = temporalSources_.find(sourceId);
    if (found==temporalSources_.end()||!found->second.source.project
        ||found->second.source.fingerprint!=receipt.sourceFingerprint
        ||found->second.source.sourceMonth!=receipt.targetMonth)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_SOURCE","The source was released or replaced before adoption.");
    if (temporalCandidate_->project.timelineCursor()!=targetMonth
        ||temporalCandidate_->project.document().documentId!=temporalCandidate_->preparedDocumentId
        ||temporalWorldSha256(*temporalCandidate_->world)!=worldSha256
        ||temporalCandidate_->world->entities().size()!=receipt.resolvedEntityCount)
        throw TimelineError("CORE_TEMPORAL_CANDIDATE_STALE","The prepared world no longer matches its verified receipt.");
    if (epoch_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_TEMPORAL_ADOPT_OVERFLOW");
    project_ = std::move(temporalCandidate_->project); builtin_ = true;
    loaded_ = true;
    stateRevision_ = 0;
    clearTemporalSources(); // Prevent cross-generation source/candidate reuse.
    selection_.resetProject();
    externalSelectionRefs_.clear();
    sourceEpoch_ = ++epoch_;
    return projectState();
}
DocumentSessionState DocumentSession::documentLoad(const std::string& input, const std::string& currentMonth) {
    if (epoch_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_SESSION_EPOCH_OVERFLOW");
    auto document = projectcodec::decodeWebStorage(input, ports_);
    const auto month = projectcodec::restoredTimelineMonth(document);
    // Both decoding and Project::replace build a validated candidate before the
    // canonical state changes. No partially parsed document can publish.
    Project candidate(referenceOnlyGeometry_); candidate.replace(std::move(document)); candidate.setTimelineCursor(month);
    project_ = std::move(candidate); builtin_ = false;
    clearTemporalSources(); selection_.resetProject(); externalSelectionRefs_.clear();
    loaded_ = true; sourceEpoch_ = ++epoch_; stateRevision_ = 0;
    return projectState();
}
std::string DocumentSession::documentSnapshot() const {requireLoaded(); return projectcodec::webSnapshot(project_.snapshot(), referenceOnlyGeometry_, !(builtin_ && referenceOnlyGeometry_));}
std::uint32_t DocumentSession::captureReplacement(std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch); if (replacementSequence_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_REPLACEMENT_OVERFLOW");
    Replacement next{project_.captureReplacement(), selection_, externalSelectionRefs_, builtin_, stateRevision_};
    replacement_ = std::move(next); replacementId_ = ++replacementSequence_; return replacementId_;
}
DocumentSessionState DocumentSession::rollbackReplacement(std::uint32_t id, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch); if (!replacement_||id!=replacementId_)throw std::invalid_argument("CORE_REPLACEMENT_ABSENT");
    if (epoch_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_SESSION_EPOCH_OVERFLOW");
    project_.restoreReplacement(replacement_->project); selection_ = std::move(replacement_->selection);
    externalSelectionRefs_ = std::move(replacement_->externalSelectionRefs);
    builtin_ = replacement_->builtin;
    stateRevision_ = replacement_->stateRevision;
    replacement_.reset(); replacementId_ = 0; clearTemporalSources(); sourceEpoch_ = ++epoch_; return projectState();
}
bool DocumentSession::releaseReplacement(std::uint32_t id) {if (!replacement_||id!=replacementId_)return false; replacement_.reset(); replacementId_ = 0; return true;}
DocumentSessionState DocumentSession::projectState() const {
    requireLoaded(); DocumentSessionState state;
    state.epoch = epoch_; state.stateRevision = stateRevision_; state.revision = project_.revision();
    state.timelineCursor = project_.timelineCursor();
    state.presentationRevision = project_.presentationRevision();
    return state;
}
bool DocumentSession::presentationCatalogLoad(PresentationCatalog catalog, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch);
    for (const auto& [id, category]:catalog.hydroLayers)
        if (trimWebText(id).empty()||(category!="river"&&category!="lake"))throw TimelineError("CORE_PRESENTATION_CATALOG","Invalid physical layer identity/category.");
    std::set<std::string> labels;
    for (const auto& id:catalog.countryLabelIds)if (trimWebText(id).empty()||!labels.insert(id).second)
        throw TimelineError("CORE_PRESENTATION_CATALOG","Invalid country-label identity.");
    for (const auto& [id, source]:catalog.builtinSubunitSources)
        if (trimWebText(id).empty()||trimWebText(source).empty())
            throw TimelineError("CORE_PRESENTATION_CATALOG","Invalid builtin subunit source identity.");
    if (epoch_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_SESSION_EPOCH_OVERFLOW");
    const auto& document = project_.document();
    auto hidden = document.presentation.webPresentation.itemVisibility;
    bool changed = false;
    const auto prune = [&](const std::string& group, const auto& rows) {
        const auto found = hidden.find(group);
        if (found==hidden.end()||found->second.empty())return;
        std::set<std::string> valid;
        for (const auto& row:rows)valid.insert(row.id);
        if (group=="hydro")for (const auto& entry:catalog.hydroLayers)valid.insert(entry.first);
        if (group=="objectLabels")valid.insert(labels.begin(), labels.end());
        auto& ids = found->second;
        for (auto it = ids.begin(); it!=ids.end();) {
            if (valid.count(it->first))++it;
            else {it = ids.erase(it); changed = true;}
        }
    };
    prune("objects", document.units);
    prune("labels", document.labels);
    prune("hydro", document.hydro);
    prune("distributions", document.distributionLayers);
    prune("objectLabels", std::vector<TerritorialUnit>{});
    if (!changed)return false;
    auto candidate = document;
    candidate.presentation.webPresentation.itemVisibility = std::move(hidden);
    candidate.presentation.catalog = std::make_shared<const PresentationCatalog>(std::move(catalog));
    project_.admitPresentation(std::move(candidate)); ++epoch_;
    return true;
}
std::shared_ptr<const ResolvedWorld> DocumentSession::resolveWorldShared(const std::string& month) const { requireLoaded(); return project_.resolveWorldShared(month); }
ResolvedWorld DocumentSession::resolveWorld(const std::string& month) const { return *resolveWorldShared(month); }
GeometryResourceAdmission DocumentSession::admitGeometryResources(const std::vector<std::pair<GeometryRef, std::string>>& payloads, std::uint32_t expectedEpoch, const std::string& targetMonth) {
    requireEpoch(expectedEpoch); auto candidate = project_.document().geometries;
    GeometryResourceAdmission result; std::set<GeometryRef> received;
    for (const auto& [ref, bytes]:payloads) {
        const auto found = candidate.resources().find(ref);
        if (found==candidate.resources().end()||!received.insert(ref).second)
            throw std::invalid_argument("INVALID_GEOMETRY_RESOURCE: undeclared or duplicate reference");
        if (candidate.get(ref)) {
            if (bytes.size()!=found->second.decodedBytes||projectcodec::sha256Bytes(bytes)!=found->second.contentSha256)
                throw std::invalid_argument("INVALID_GEOMETRY_RESOURCE: content mismatch");
            continue;
        }
        auto geometry = projectcodec::decodeGeometryResource(found->second, bytes);
        candidate.insertCanonical(ref, std::move(geometry));
        result.admitted.push_back(ref);
    }
    // An explicit all-resource request (no month) is allowed to materialize
    // the complete archive for export. Interactive preparation pins only
    // the currently displayed and requested target months.
    if (!targetMonth.empty()) {
        const auto current = project_.resolveTimelineMetadata(project_.timelineCursor());
        const auto target = project_.resolveTimelineMetadata(targetMonth);
        auto protectedRefs = project_.protectedGeometryResources(current.get(), target.get());
        protectedRefs.insert(received.begin(), received.end());
        result.evicted = candidate.trimResourceCache(protectedRefs, project_.resourceCache_, geometryCacheBudget_);
        if (!referenceOnlyGeometry_)candidate.requireReady(target->requiredGeometries());
    }
    if (!result.admitted.empty()||!result.evicted.empty())project_.admitGeometryResources(std::move(candidate));
    return result;
}
bool DocumentSession::setTimelineCursor(const std::string& month, std::uint32_t expectedEpoch, std::shared_ptr<const ResolvedWorld>* resolvedForResponse, std::vector<GeometryRef>* evictedResources) {
    requireLoaded(); if (expectedEpoch!=epoch_)throw std::invalid_argument("STALE_REVISION: session epoch changed");
    if (epoch_==std::numeric_limits<std::uint32_t>::max())throw std::overflow_error("CORE_SESSION_EPOCH_OVERFLOW");
    // Selection and the Worker response share the same resolved month.
    const auto world = project_.resolveWorldShared(month); auto nextSelection = selection_;
    nextSelection.prune([&](const SelectionRef& ref) {return (ref.domain=="territorial"||ref.domain=="hydro")?world->find(ObjectRef{ref.domain, ref.id})!=nullptr:selectionRefExists(ref);});
    // The immutable result is shared by selection, projection and transport.
    if (resolvedForResponse)*resolvedForResponse = world;
    const bool cursorChanged = project_.timelineCursor()!=month;
    std::vector<GeometryRef> discarded;
    if (!project_.setTimelineCursor(month, world, evictedResources?evictedResources:&discarded, geometryCacheBudget_))return false;
    sourceEpoch_ = ++epoch_; selection_ = std::move(nextSelection); return cursorChanged;
}
void DocumentSession::requireEpoch(std::uint32_t expectedEpoch) const {
    requireLoaded(); if (expectedEpoch!=epoch_)throw std::invalid_argument("STALE_REVISION: session epoch changed");
}
bool DocumentSession::selectionCatalogLoad(const std::string& domain, const std::vector<SelectionCatalogEntry>& refs, std::uint32_t expectedEpoch) {
    requireEpoch(expectedEpoch); if (domain!="placeBuiltin"&&domain!="hydroBuiltin")throw std::invalid_argument("CORE_SELECTION_CATALOG: expected an external domain");
    std::map<SelectionRef, std::optional<std::string>> catalog;
    for (const auto& entry:refs) {
        const auto& ref = entry.ref;
        if (ref.domain!=domain||ref.id.empty()||ref.type.empty()||(entry.logicalId&&entry.logicalId->empty())||!catalog.emplace(ref, entry.logicalId).second)
            throw std::invalid_argument("CORE_SELECTION_CATALOG: invalid or duplicate external identity");
        if (domain!="hydroBuiltin"&&!entry.sourceIds.empty())throw std::invalid_argument("CORE_SELECTION_CATALOG: source IDs belong to hydro");
        for (const auto& source:entry.sourceIds)if (source.empty())throw std::invalid_argument("CORE_SELECTION_CATALOG: empty hydro source ID");
        if (!entry.sourceIds.empty()&&!entry.logicalId)throw std::invalid_argument("CORE_SELECTION_CATALOG: hydro aliases need explicit logical ID");
    }
    auto selected = selection_;
    selected.prune([&](const SelectionRef& ref) {
        return ref.domain!=domain || catalog.count(ref)!=0;
    });
    for (auto it = externalSelectionRefs_.begin(); it!=externalSelectionRefs_.end();)
        if (it->first.domain==domain) it = externalSelectionRefs_.erase(it); else ++it;
    externalSelectionRefs_.merge(catalog); selection_ = std::move(selected);
    return false;
}
bool DocumentSession::selectionRefExists(const SelectionRef& ref) const {
    const ObjectRef object{ref.domain, ref.id};
    return project_.hasActiveObject(object)||externalSelectionRefs_.count(ref)!=0;
}
}
