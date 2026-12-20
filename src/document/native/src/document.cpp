#include <pandolab/document.h>
#include <pandolab/geometrypredicates.h>
#include "documentstate.h"
#include <algorithm>
#include <cmath>
#include <set>
#include <stdexcept>

namespace pandolab {
namespace {
void require(bool ok, const std::string& code) { if (!ok) throw std::invalid_argument(code); }
void point(Point p) { require(std::isfinite(p.x)&&std::isfinite(p.y)&&std::abs(p.x)<=180&&std::abs(p.y)<=90,"INVALID_GEOMETRY: coordinate"); }
void validateGeometry(const Geometry& g, bool canonical) {
    if (g.type=="Point" || g.type=="MultiPoint") {
        require(!g.points.empty() && (g.type!="Point" || g.points.size()==1) && g.lines.empty() && g.polygons.empty(),"INVALID_GEOMETRY: points");
        for (auto p:g.points) point(p);
    } else if (g.type=="LineString" || g.type=="MultiLineString") {
        require(!g.lines.empty() && (g.type!="LineString" || g.lines.size()==1) && g.points.empty() && g.polygons.empty(),"INVALID_GEOMETRY: lines");
        for (const auto& r:g.lines) { require(r.size()>=2,"INVALID_GEOMETRY: line size"); for (auto p:r) point(p); }
    } else {
        require((g.type=="Polygon" || g.type=="MultiPolygon") && !g.polygons.empty() && (g.type!="Polygon" || g.polygons.size()==1) && g.points.empty() && g.lines.empty(),"INVALID_GEOMETRY: polygon type");
        for (const auto& poly:g.polygons) {
            require(!poly.empty(),"INVALID_GEOMETRY: empty polygon");
            for (const auto& ring:poly) {
                require(ring.size()>=4 && ring.front().x==ring.back().x && ring.front().y==ring.back().y,"INVALID_GEOMETRY: open ring");
                if (canonical) {
                    for (const auto p:ring)point(p);
                    require(validateClippedTerritorialRing(ring).empty(),"INVALID_GEOMETRY: invalid canonical ring");
                } else {
                    double area = 0;
                    for (std::size_t i = 0; i<ring.size(); ++i) { point(ring[i]); auto a = ring[i], b = ring[(i+1)%ring.size()]; area+=a.x*b.y-b.x*a.y; }
                    require(std::abs(area)>=1e-14,"INVALID_GEOMETRY: degenerate ring");
                }
            }
        }
    }
}
}
void GeometryStore::declareResource(GeometryRef ref, GeometryResource resource) {
    require(!ref.id.empty()&&ref.version>0&&resource.decodedBytes>0&&resource.decodedBytes<=64*1024*1024
        &&resource.contentSha256.size()==64&&std::all_of(resource.contentSha256.begin(), resource.contentSha256.end(), [](char c) {return(c>='0'&&c<='9')||(c>='a'&&c<='f');})
        &&(resource.type=="Polygon"||resource.type=="MultiPolygon"||resource.type=="LineString"||resource.type=="MultiLineString"),"INVALID_GEOMETRY_RESOURCE");
    const auto shape = get(ref); require(!shape||shape->type==resource.type,"INVALID_GEOMETRY_RESOURCE: type mismatch");
    require(resources_.emplace(std::move(ref), std::move(resource)).second,"DUPLICATE_ID: geometry resource");
}
bool GeometryStore::contains(const GeometryRef& ref) const {return versions_.count(ref)||resources_.count(ref);}
std::string GeometryStore::type(const GeometryRef& ref) const {
    if (const auto shape = get(ref))return shape->type;
    const auto found = resources_.find(ref); return found==resources_.end()?std::string{}:found->second.type;
}
void GeometryStore::requireReady(const std::vector<GeometryRef>& refs) const {
    std::set<GeometryRef> missing; for (const auto& ref:refs)if (!get(ref))missing.insert(ref);
    if (!missing.empty())throw GeometryUnavailable({missing.begin(), missing.end()});
}
void GeometryStore::insert(GeometryRef ref, Geometry geometry) {
    require(!ref.id.empty() && ref.version>0,"INVALID_GEOMETRY: version");
    validateGeometry(geometry, false);
    require(!resources_.count(ref)||resources_.at(ref).type==geometry.type,"INVALID_GEOMETRY_RESOURCE: type mismatch");
    require(versions_.emplace(std::move(ref), std::make_shared<const Geometry>(std::move(geometry))).second,"DUPLICATE_ID: geometry version");
}
void GeometryStore::insertCanonical(GeometryRef ref, Geometry geometry) {
    require(!ref.id.empty() && ref.version>0,"INVALID_GEOMETRY: version");
    validateGeometry(geometry, true);
    require(!resources_.count(ref)||resources_.at(ref).type==geometry.type,"INVALID_GEOMETRY_RESOURCE: type mismatch");
    require(versions_.emplace(std::move(ref), std::make_shared<const Geometry>(std::move(geometry))).second,"DUPLICATE_ID: geometry version");
}
void GeometryStore::retain(GeometryRef ref, std::shared_ptr<const Geometry> geometry) {
    require(!ref.id.empty()&&ref.version>0&&bool(geometry),"INVALID_GEOMETRY: retained version");
    validateGeometry(*geometry, true);
    require(versions_.emplace(std::move(ref), std::move(geometry)).second,"DUPLICATE_ID: geometry version");
}
void GeometryStore::retainFrom(const GeometryStore& source, const GeometryRef& sourceRef, GeometryRef destination) {
    require(!destination.id.empty()&&destination.version>0,"INVALID_GEOMETRY: retained version");
    const auto found = source.versions_.find(sourceRef); require(found!=source.versions_.end(),"DANGLING_REF: retained geometry");
    require(versions_.emplace(std::move(destination), found->second).second,"DUPLICATE_ID: geometry version");
}
std::shared_ptr<const Geometry> GeometryStore::get(const GeometryRef& ref) const {
    auto it = versions_.find(ref); return it==versions_.end()?nullptr:it->second;
}
bool GeometryStore::retainReadyFrom(const GeometryStore& source) {
    bool changed = false;
    for (const auto& [ref, resource]:source.resources_) {
        const auto target = resources_.find(ref); if (target==resources_.end())continue;
        require(std::tie(target->second.type, target->second.contentSha256, target->second.decodedBytes)==
            std::tie(resource.type, resource.contentSha256, resource.decodedBytes),"INVALID_GEOMETRY_RESOURCE: immutable catalog conflict");
        if (!get(ref)&&source.get(ref)) {retainFrom(source, ref, ref); changed = true;}
    }
    return changed;
}
std::vector<GeometryRef> GeometryStore::resourceCacheEvictions(const std::set<GeometryRef>& protectedRefs, GeometryResourceCache& cache, std::uint64_t budget) const {
    std::uint64_t bytes = 0;
    struct Entry {GeometryRef ref; std::uint64_t bytes, access;};
    std::vector<Entry> inactive;
    for (auto it = cache.entries.begin(); it!=cache.entries.end();) {
        if (!versions_.count(it->first)||!resources_.count(it->first))it = cache.entries.erase(it);
        else ++it;
    }
    for (const auto& [ref, geometry]:versions_) {
        const auto found = resources_.find(ref); if (found==resources_.end())continue;
        const auto& resource = found->second; const auto& shape = *geometry;
        // Conservative coordinate allocation estimate for the native and
        // projected JS caches; not a process RSS or GPU memory measurement.
        auto& entry = cache.entries[ref];
        if (entry.hash!=resource.contentSha256) {
            std::uint64_t cost = 64ull*shape.points.size();
            for (const auto& line:shape.lines)cost+=64ull*line.size()+64;
            for (const auto& polygon:shape.polygons)for (const auto& ring:polygon)cost+=64ull*ring.size()+64;
            entry = {resource.contentSha256, std::max(cost, resource.decodedBytes), 0};
        }
        bytes+=entry.bytes;
        if (protectedRefs.count(ref))entry.access = ++cache.clock;
        else inactive.push_back({ref, entry.bytes, entry.access});
    }
    if (bytes<=budget)return {};
    std::sort(inactive.begin(), inactive.end(), [](const auto& a, const auto& b) {
        return std::tie(a.access, a.ref)<std::tie(b.access, b.ref);
    });
    std::vector<GeometryRef> evicted;
    for (const auto& row:inactive) {
        if (bytes<=budget)break;
        bytes-=row.bytes; cache.entries.erase(row.ref); evicted.push_back(row.ref);
    }
    return evicted;
}
void GeometryStore::evictResources(const std::vector<GeometryRef>& refs) {
    for (const auto& ref:refs) {
        if (!resources_.count(ref))throw std::invalid_argument("INVALID_GEOMETRY_RESOURCE: cannot evict an authored version");
        versions_.erase(ref);
    }
}
std::vector<GeometryRef> GeometryStore::trimResourceCache(const std::set<GeometryRef>& protectedRefs, GeometryResourceCache& cache, std::uint64_t budget) {
    auto evicted = resourceCacheEvictions(protectedRefs, cache, budget);
    evictResources(evicted); return evicted;
}
std::vector<TimelineEntityIdentity> timelineEntityCatalog(const ProjectDocument& d) {
    std::vector<TimelineEntityIdentity> result;
    for (const auto& unit:d.units)result.push_back({territorialRef(unit.id), "general"});
    for (const auto& water:d.hydro)result.push_back({ObjectRef{"hydro", water.id}, water.kind});
    return result;
}
namespace {
template<class Rows> auto staticRowStatus(const Rows& rows) {
    std::map<ObjectRef, bool> result;
    for (const auto& row:rows) {
        const auto [it, inserted] = result.emplace(row.objectRef, !row.validity.from&&!row.validity.to);
        if (!inserted)it->second = false;
    }
    return result;
}
template<class Rows> auto& staticRow(Rows& rows, const ObjectRef& id) {
    auto found = rows.end();
    for (auto it = rows.begin(); it!=rows.end(); ++it)if (it->objectRef==id) {
        if (found!=rows.end()||it->validity.from||it->validity.to)
            throw TimelineError("TIMELINE_ACTIVATION","Static timeline lookup requires a single unbounded record.");
        found = it;
    }
    if (found==rows.end())throw TimelineError("TIMELINE_ACTIVATION","Static timeline lookup requires a single unbounded record.");
    return *found;
}
}
bool isStaticTimeline(const ProjectDocument& d) {
    if (!d.timelineRecords.propertyBindings.empty())return false;
    const auto lifetimes = staticRowStatus(d.timelineRecords.lifetimes);
    const auto geometries = staticRowStatus(d.timelineRecords.geometryBindings);
    const auto parents = staticRowStatus(d.timelineRecords.parentRelations);
    const auto single = [](const auto& rows, const ObjectRef& ref) {
        const auto it = rows.find(ref); return it!=rows.end()&&it->second;
    };
    for (const auto& unit:d.units) {
        const auto ref = territorialRef(unit.id);
        if (!single(lifetimes, ref)||!single(geometries, ref)||!single(parents, ref))return false;
    }
    for (const auto& water:d.hydro) {
        const ObjectRef ref{"hydro", water.id};
        if (!single(lifetimes, ref)||!single(geometries, ref))return false;
    }
    return true;
}
const TimelineGeometryBinding& staticGeometryBinding(const ProjectDocument& d, const ObjectRef& id) {return staticRow(d.timelineRecords.geometryBindings, id);}
const TimelineParentRelation& staticParentRelation(const ProjectDocument& d, const std::string& id) {return staticRow(d.timelineRecords.parentRelations, territorialRef(id));}
bool isRootGeneral(const ProjectDocument& d, const TerritorialUnit& u) {
    return u.kind==UnitKind::General&&staticParentRelation(d, u.id).parentId.empty();
}
namespace {
DocumentIndex validateDocumentImpl(const ProjectDocument& d, TimelineRecords* normalized) {
    validatePresentation(d);
    require(!d.documentId.empty(),"INVALID_DOCUMENT: documentId");
    DocumentIndex idx;
    for (std::size_t i = 0; i<d.units.size(); ++i) {
        const auto& u = d.units[i]; auto ref = territorialRef(u.id);
        const auto metadata = codecjson::parse(u.metadata);
        if (metadata.object.count("nameDetails"))normalizeTerritorialNames(metadata.object.at("nameDetails"));
        require(!u.id.empty(),"INVALID_UNIT: id");
        require(u.kind==UnitKind::General,"INVALID_UNIT: kind");
        if (u.libraryOrigin) {
            require(!u.libraryOrigin->libraryId.empty()&&!u.libraryOrigin->geometryVersionId.empty(),
                    "INVALID_LIBRARY_ORIGIN: identity");
            if (u.libraryOrigin->referenceDate)parseTemporal(*u.libraryOrigin->referenceDate);
            for (const auto& missing:u.libraryOrigin->missingLibraryRefs)
                require(!missing.empty(),"INVALID_LIBRARY_ORIGIN: missing ref");
        }
        require(idx.objects.emplace(ref, i).second,"DUPLICATE_ID: territorial unit");
        require(d.presentation.objectStyles.count(ref),"DANGLING_REF: presentation missing");
    }
    indexContent(d, idx);
    for (const auto& [ref, s]:d.presentation.objectStyles) require(idx.objects.count(ref)&&s.color<=0xffffff,"INVALID_STYLE");
    auto records = normalizeTimelineRecords(d.timelineRecords, {timelineEntityCatalog(d), [&](const ObjectRef&, const GeometryRef& ref) {
        return d.geometries.type(ref);
    }});
    for (const auto& binding:records.geometryBindings)idx.geometryUsers[binding.geometryRef].push_back(binding.objectRef);
    for (std::size_t i = 0; i<records.parentRelations.size(); ++i) {
        const auto& row = records.parentRelations[i]; const auto owner = territorialRef(row.objectRef.id);
        idx.parentRelationsByUnit[owner].push_back(i);
        if (!row.parentId.empty()) {const auto parent = territorialRef(row.parentId); idx.children[parent].push_back(owner); idx.dependents[parent].push_back(owner);}
    }
    std::set<std::string> extensionIds;
    for (const auto& e:d.extensions) {
        require(!e.id.empty()&&extensionIds.insert(e.id).second&&!e.payload.empty(),"INVALID_EXTENSION");
        require(e.dependencyKnowledge=="known"||e.dependencyKnowledge=="unknown","INVALID_EXTENSION: dependencies");
        require(e.status=="unsupported"||e.status=="migrationArchive","INVALID_EXTENSION: status");
        for (const auto& ref:e.dependencies) {
            require(idx.objects.count(ref),"DANGLING_REF: extension");
            idx.dependents[ref].push_back({"extension", e.id});
        }
    }
    validateGeometryProvenance(d);
    if(normalized)*normalized=std::move(records);
    return idx;
}
}
DocumentIndex validateDocument(const ProjectDocument& d) {return validateDocumentImpl(d, nullptr);}
DocumentIndex normalizeAndIndexDocument(ProjectDocument& d) {return validateDocumentImpl(d, &d.timelineRecords);}
} // namespace pandolab
