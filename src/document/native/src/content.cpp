#include <pandolab/document.h>
#include <pandolab/losslessjson.h>
#include "documentstate.h"
#include <algorithm>
#include <cmath>
#include <set>
#include <stdexcept>

namespace pandolab {
DistributionReferenceStatus inspectDistributionReference(bool layerExists,DistributionReferenceMode mode,
    bool finiteValue,bool territoryExists) {
    return {!layerExists,mode==DistributionReferenceMode::Invalid,!finiteValue,
        mode==DistributionReferenceMode::Territorial&&!territoryExists};
}
namespace {
void require(bool ok, const char* message) {
    if (!ok) throw std::invalid_argument(message);
}
void source(const SourceProvenance& s) {
    static const std::set<std::string> kinds={"user","builtin","library","gis","legacy","plugin","unsupported"};
    require(kinds.count(s.kind),"INVALID_SOURCE: kind");
    require(!s.details.empty(),"INVALID_SOURCE: details");
}
}

std::set<std::string> hydroWebPropertyFields(const HydroFeature& row) {
    if(row.webPropertyFields)return *row.webPropertyFields;
    std::set<std::string> fields={"name","notes","category","locked","displayColor","source","pandolab_schema_version","pandolab_domain","pandolab_id"};
    if(row.sourceFeatureId)fields.insert("sourceFeatureId");return fields;
}
std::set<std::string> labelWebFields(const PlaceLabel& row) {
    if(row.webFields)return *row.webFields;
    std::set<std::string> fields={"id","name","kind","notes","coordinates","territorialUnitId","source"};
    if(row.sourcePlaceId)fields.insert("sourcePlaceId");if(row.metadata)fields.insert("metadata");return fields;
}
namespace {
void indexContentImpl(const ProjectDocument& d,DocumentIndex& idx) {
    auto add=[&](const char* domain,const std::string& id,std::size_t i) {
        ObjectRef ref{domain,id};
        require(!id.empty() && idx.objects.emplace(ref,i).second,"DUPLICATE_ID: content");
        return ref;
    };
    auto geometry=[&](const ObjectRef& ref,const GeometryRef& g) {
        auto value=d.geometries.get(g);
        require(bool(value),"DANGLING_REF: content geometry");
        idx.geometryUsers[g].push_back(ref);
        return value;
    };
    auto territory=[&](const ObjectRef& owner,const ObjectRef& ref) {
        require(ref.domain=="territorial"&&!ref.id.empty()&&idx.objects.count(ref),"DANGLING_REF: content territory");
        if(idx.objects.count(ref))idx.dependents[ref].push_back(owner);
    };
    for(const auto& [ref,details]:d.countryDetails) {
        require(ref.domain=="territorial" && idx.objects.count(ref),"INVALID_COUNTRY_DETAILS");
    }
    for(const auto& [ref,s]:d.symbols) {
        require(ref.domain=="territorial" && idx.objects.count(ref),"DANGLING_REF: symbol owner");
        require(s.policy==FlagPolicy::Default || s.policy==FlagPolicy::None || s.policy==FlagPolicy::Embedded,"INVALID_FLAG: policy");
        require(s.policy==FlagPolicy::Embedded ? !s.embeddedDataUrl.empty() : s.embeddedDataUrl.empty(),"INVALID_FLAG: payload");
    }
    for(const auto& unit:d.units) {
        const auto annotations=codecjson::parse(unit.metadata);
        require(annotations.kind==codecjson::Value::Object,"INVALID_METADATA: expected object");
        const auto owner=territorialRef(unit.id);
        require(!d.countryDetails.count(owner)||!annotations.object.count("capital"),"DUPLICATE_METADATA_OWNER: capital");
        require(!d.symbols.count(owner)||!annotations.object.count("flagDataUrl"),"DUPLICATE_METADATA_OWNER: flagDataUrl");
    }
    static const std::set<std::string> labelKinds={"capital","city","town","region","mountain","water","custom"};
    for(std::size_t i=0;i<d.labels.size();++i) {
        const auto& v=d.labels[i]; auto ref=add("label",v.id,i);
        require(labelKinds.count(v.kind),"INVALID_LABEL: kind");
        require(geometry(ref,v.geometry)->type=="Point","INVALID_LABEL: geometry");
        if(v.territory) {
            // The current Web territorialUnitId is a non-owning annotation:
            // deletion may leave it stored. Native wire admission separately
            // requires an existing owner at its strict platform boundary.
            require(v.territory->domain=="territorial"&&!v.territory->id.empty(),"INVALID_LABEL: territorial annotation");
            if(idx.objects.count(*v.territory))idx.dependents[*v.territory].push_back(ref);
        }
        source(v.source);
        if(v.metadata)codecjson::parse(*v.metadata);
    }
    for(std::size_t i=0;i<d.hydro.size();++i) {
        const auto& v=d.hydro[i]; auto ref=add("hydro",v.id,i);
        require(v.kind=="river"||v.kind=="lake","INVALID_HYDRO: kind");
        for(const auto& binding:d.timelineRecords.geometryBindings)if(binding.objectRef==ref) {
            const auto type=d.geometries.type(binding.geometryRef);require(!type.empty(),"DANGLING_REF: water geometry");
            require((v.kind=="river"&&(type=="LineString"||type=="MultiLineString"))||(v.kind=="lake"&&(type=="Polygon"||type=="MultiPolygon")),"INVALID_HYDRO: geometry kind");
        }
        require(v.color<=0xffffff,"INVALID_HYDRO: color"); source(v.source);
        const auto annotations=codecjson::parse(v.annotations);
        require(annotations.kind==codecjson::Value::Object,"INVALID_HYDRO: annotations");
        for(const auto* key:{"name","notes","category","locked","displayColor","source","pandolab_schema_version","pandolab_domain","pandolab_id","sourceFeatureId","visible","stroke_width","stroke_widths","border_aligned","connectivity"})
            require(!annotations.object.count(key),"DUPLICATE_HYDRO_PROPERTY_OWNER");
    }
    for(std::size_t i=0;i<d.distributionLayers.size();++i) {
        const auto& v=d.distributionLayers[i]; add("distributionLayer",v.id,i);
        require(!v.valueScale.manual||(std::isfinite(v.valueScale.min)&&std::isfinite(v.valueScale.max)&&v.valueScale.min<v.valueScale.max),"INVALID_DISTRIBUTION: value scale");
        require(v.color<=0xffffff,"INVALID_DISTRIBUTION: color"); temporalBounds(v.validity);
    }
    std::map<std::string,std::optional<std::string>> distributionParents;
    for(const auto& layer:d.distributionLayers)distributionParents[layer.id]=layer.parentId;
    for(const auto& v:d.distributionLayers) {
        const auto chain=inspectReferenceChain(distributionParents,v.id);
        require(chain!=ReferenceChainStatus::Cycle,"DISTRIBUTION_CYCLE");
        require(chain!=ReferenceChainStatus::Missing,"DANGLING_REF: distribution parent");
        if(v.parentId) idx.dependents[{"distributionLayer",*v.parentId}].push_back({"distributionLayer",v.id});
    }
    for(std::size_t i=0;i<d.distributionEntries.size();++i) {
        const auto& v=d.distributionEntries[i]; auto ref=add("distributionEntry",v.id,i);
        const auto mode=bool(v.territory)==bool(v.geometry)?DistributionReferenceMode::Invalid:
            v.territory?DistributionReferenceMode::Territorial:DistributionReferenceMode::Geometry;
        const auto status=inspectDistributionReference(idx.objects.count({"distributionLayer",v.layerId}),mode,
            std::isfinite(v.value),!v.territory||idx.objects.count(*v.territory));
        require(!status.missingLayer,"DANGLING_REF: distribution layer");
        idx.dependents[{"distributionLayer",v.layerId}].push_back(ref);
        require(!status.invalidMode,"INVALID_DISTRIBUTION: exactly one source required");
        require(!status.invalidValue,"INVALID_DISTRIBUTION: value");
        temporalBounds(v.validity);
        if(v.territory) {
            require(!status.missingTerritory,"DANGLING_REF: content territory");
            territory(ref,*v.territory);
        }
        if(v.geometry) {
            const auto type=geometry(ref,*v.geometry)->type;
            require(type=="Polygon" || type=="MultiPolygon","INVALID_DISTRIBUTION: geometry");
        }
    }
}

}
void indexContent(const ProjectDocument& d,DocumentIndex& index){indexContentImpl(d,index);}
}
