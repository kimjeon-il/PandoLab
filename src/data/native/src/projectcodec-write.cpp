#include "projectcodec-detail.h"
#include <pandolab/timeline-storage.h>
#include <pandolab/timeline-resolver.h>
#include <pandolab/geometryprovenance.h>
#include <pandolab/webtext.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <set>
#include <stdexcept>
#include <type_traits>

namespace pandolab::projectcodec {
using namespace codec_detail;
namespace {
V libraryOriginValue(const LibraryOrigin& origin) {
    V missing=V::arr();
    for(const auto& ref:origin.missingLibraryRefs)missing.array.push_back(V::str(ref));
    return object({{"libraryId",V::str(origin.libraryId)},
                   {"geometryVersionId",V::str(origin.geometryVersionId)},
                   {"referenceDate",origin.referenceDate?V::str(*origin.referenceDate):V{}},
                   {"sourceId",V::str(origin.sourceId)},{"sourceVersion",V::str(origin.sourceVersion)},
                   {"certainty",V::str(origin.certainty)},
                   {"partial",V::boolean(origin.partial)},{"missingLibraryRefs",missing}});
}

V geometryProvenanceValue(const GeometryProvenance& provenance) {
    V originals=V::arr(),allocations=V::arr(),opaque=V::arr();
    for(const auto& ref:provenance.originalArchive)originals.array.push_back(geometryRefValue(ref));
    for(const auto& [ref,allocation]:provenance.inlineAllocations)
        allocations.array.push_back(object({{"ref",geometryRefValue(ref)},{"createdFor",refValue(allocation.createdFor)},
            {"geometrySha256",V::str(allocation.geometrySha256)},{"promoted",V::boolean(allocation.promoted)}}));
    for(const auto& [path,hash]:provenance.opaqueBaseline)
        opaque.array.push_back(object({{"path",V::str(path)},{"sha256",V::str(hash)}}));
    return object({{"schemaVersion",V::num(1)},{"originalArchive",originals},{"inlineAllocations",allocations},
                   {"opaqueBaseline",opaque},{"opaqueUncertain",V::boolean(provenance.opaqueUncertain)}});
}

V timelineRecordsValue(const TimelineRecords& records) {
    V life=V::arr(),bindings=V::arr(),parents=V::arr(),properties=V::arr();
    auto row=[](const auto& record){return object({{"id",V::str(record.id)},{"objectRef",refValue(record.objectRef)},{"validFrom",record.validity.from?V::str(*record.validity.from):V{}},{"validTo",record.validity.to?V::str(*record.validity.to):V{}}});};
    for(const auto& record:records.lifetimes)life.array.push_back(row(record));
    for(const auto& record:records.geometryBindings){auto value=row(record);value.object["geometryRef"]=geometryRefValue(record.geometryRef);if(record.rendering!="{}")value.object["rendering"]=codecjson::parse(record.rendering);bindings.array.push_back(std::move(value));}
    for(const auto& record:records.parentRelations){auto value=row(record);value.object["parentId"]=V::str(record.parentId);value.object["coverageMode"]=V::str(record.coverageMode);parents.array.push_back(std::move(value));}
    for(const auto& record:records.propertyBindings){auto value=row(record);value.object["property"]=V::str(record.property);value.object["value"]=codecjson::parse(record.value);properties.array.push_back(std::move(value));}
    return object({{"schemaVersion",V::num(records.schemaVersion)},{"lifetimes",life},{"geometryBindings",bindings},{"parentRelations",parents},{"propertyBindings",properties}});
}

std::string decimalValue(std::string token) {
    std::transform(token.begin(),token.end(),token.begin(),[](unsigned char c){return static_cast<char>(std::tolower(c));});
    const auto split=token.find('e');const auto mantissa=token.substr(0,split);
    std::int64_t exponent=0;if(split!=std::string::npos) {
        const auto value=token.substr(split+1);std::size_t end=0;
        try { exponent=std::stoll(value,&end); }catch(const std::exception&){throw std::invalid_argument("UNREPRESENTABLE_WEB_NUMBER");}
        require(end==value.size(),"UNREPRESENTABLE_WEB_NUMBER");
    }
    require(exponent>=-1000000000&&exponent<=1000000000,"UNREPRESENTABLE_WEB_NUMBER");
    auto digits=mantissa;const bool negative=!digits.empty()&&digits.front()=='-';if(negative)digits.erase(0,1);
    const auto point=digits.find('.');if(point!=std::string::npos){exponent-=digits.size()-point-1;digits.erase(point,1);}
    while(!digits.empty()&&digits.front()=='0')digits.erase(0,1);
    if(digits.empty())return negative?"-0":"0";
    while(digits.back()=='0'){digits.pop_back();++exponent;}
    return (negative?"-":"")+digits+"e"+std::to_string(exponent);
}
void requireWebNumbers(const V& value) {
    if(value.kind==V::Number) {
        double number=0;try { number=codecjson::finiteNumber(value); }catch(const std::exception&){throw std::invalid_argument("UNREPRESENTABLE_WEB_NUMBER");}
        require(decimalValue(value.raw)==decimalValue(V::num(number).raw),"UNREPRESENTABLE_WEB_NUMBER");
    }else if(value.kind==V::Array)for(const auto& child:value.array)requireWebNumbers(child);
    else if(value.kind==V::Object)for(const auto& entry:value.object)requireWebNumbers(entry.second);
}
V validatedEntityMetadata(const std::string& bytes,bool preserveOpaqueAnnotations=false) {
    auto value=jsonObject(bytes);
    for(const auto* key:{"sovereignId","sovereign","sovereignty","politicalRelations"})require(!value.object.count(key),"UNSUPPORTED_POLITICAL_RELATION");
    for(const auto* key:{"capital","flagDataUrl","nameSource","libraryOrigin"}) {
        if(preserveOpaqueAnnotations&&(std::string(key)=="capital"||std::string(key)=="flagDataUrl"))continue;
        require(!value.object.count(key),"DUPLICATE_METADATA_OWNER");
    }
    return value;
}
V sourceValue(const SourceProvenance& s) {
    return object({{"kind",V::str(s.kind)},{"dataset",V::str(s.dataset)},{"version",V::str(s.version)},
        {"sourceId",V::str(s.sourceId)},{"sourceFormat",V::str(s.sourceFormat)},{"sourceType",V::str(s.sourceType)},
        {"importedAt",V::str(s.importedAt)},{"details",jsonObject(s.details)}});
}

V webPresentationValue(const ProjectDocument& d) {
    const auto& web=d.presentation.webPresentation;
    V groups=V::obj(),overrides=V::obj(),order=V::arr(),overlayOrder=V::arr();
    auto writeStyles=[](const auto& source,V& target){for(const auto& [key,s]:source){V v=V::obj();if(s.colorVisible)v.object["colorVisible"]=V::boolean(*s.colorVisible);if(s.boundaryVisible)v.object["boundaryVisible"]=V::boolean(*s.boundaryVisible);if(s.labelsVisible)v.object["labelsVisible"]=V::boolean(*s.labelsVisible);if(s.boundaryWidth)v.object["boundaryWidth"]=V::num(*s.boundaryWidth);if(s.blendMode)v.object["blendMode"]=V::str(*s.blendMode);target.object[key]=v;}};
    writeStyles(web.styles,groups);writeStyles(web.objectStyles,overrides);for(const auto& key:web.objectOrder)order.array.push_back(V::str(key));for(const auto& key:web.overlayOrder)overlayOrder.array.push_back(V::str(key));
    auto distributionSettings=object({{"renderMode",V::str(web.distributionSettings.renderMode==DistributionRenderMode::Single?"single":"overlap")},{"activeLayerId",V::str(web.distributionSettings.activeLayerId)},{"boundaryVisible",V::boolean(web.distributionSettings.boundaryVisible)}});
    auto webValue=object({{"styles",groups},{"objectStyles",overrides},{"objectOrder",order},{"overlayOrder",overlayOrder},{"distributionSettings",distributionSettings}});
    if(!web.overlayOrderPresent)webValue.object.erase("overlayOrder");
    return webValue;
}

V webSourceValue(const SourceProvenance& value){auto result=sourceValue(value);result.object["schemaVersion"]=V::num(1);return result;}

V labelSettingsValue(const LabelSettings& settings) {
    V result=object({{"pinned",V::boolean(settings.pinned)},{"collisionGroup",V::str(settings.collisionGroup)}});
    result.object["priority"]=settings.priority?V::num(*settings.priority):V{};result.object["minZoom"]=settings.minZoom?V::num(*settings.minZoom):V::num(0);result.object["maxZoom"]=settings.maxZoom&&std::isfinite(*settings.maxZoom)?V::num(*settings.maxZoom):V{};
    result.object["manualPosition"]=settings.manualPosition?pointValue(*settings.manualPosition):V{};
    if(settings.webMinZoomNull)result.object["minZoom"]=V{};
    if(settings.webFields) {
        for(auto it=result.object.begin();it!=result.object.end();) {
            if(!settings.webFields->count(it->first))it=result.object.erase(it);else ++it;
        }
    }
    for(const auto& [key,value]:jsonObject(settings.annotations).object){require(!result.object.count(key),"DUPLICATE_LABEL_SETTINGS_OWNER");result.object[key]=value;}
    return result;
}
}

namespace {
V webIdentity(const ProjectDocument& d,const TerritorialUnit& u) {
const auto owner=territorialRef(u.id);auto metadata=validatedEntityMetadata(u.metadata,true);if(const auto details=d.countryDetails.find(owner);details!=d.countryDetails.end())metadata.object["capital"]=V::str(details->second.capital);if(const auto symbol=d.symbols.find(owner);symbol!=d.symbols.end()&&symbol->second.policy!=FlagPolicy::Default)metadata.object["flagDataUrl"]=symbol->second.policy==FlagPolicy::None?V{}:V::str(symbol->second.embeddedDataUrl);
        if(!u.baseName.empty()||!u.nameExplicit)metadata.object["nameSource"]=object({{"baseName",V::str(u.baseName)},{"nameExplicit",V::boolean(u.nameExplicit)}});if(u.libraryOrigin)metadata.object["libraryOrigin"]=libraryOriginValue(*u.libraryOrigin);
        const auto& style=d.presentation.objectStyles.at(owner);V color=V::obj();if(style.explicitColor)color.object["color"]=colorValue(style.color);
        return object({{"type",V::str("Feature")},{"id",V::str(u.id)},{"geometry",V{}},{"properties",object({{"schemaVersion",V::num(TerritorialIdentityVersion)},{"entityKind",V::str("general")},{"name",V::str(u.name)},{"notes",V::str(u.notes)},{"locked",V::boolean(u.locked)},{"style",color},{"metadata",metadata},{"sourceFolderId",V::str(u.sourceFolderId)},{"sourceEntityId",V::str(u.sourceEntityId)},{"sourceGeometryVersion",V::str(u.sourceGeometryVersion)}})}});
}
}
namespace {
V webLabel(const ProjectDocument& d,const PlaceLabel& label,const Geometry* supplied=nullptr) {
    const auto stored=d.geometries.get(label.geometry);const auto shape=supplied?supplied:stored.get();require(shape&&shape->type=="Point","INVALID_LABEL_GEOMETRY");
    auto row=object({{"id",V::str(label.id)},{"name",V::str(label.name)},{"kind",V::str(label.kind)},{"notes",V::str(label.notes)},
        {"coordinates",pointValue(shape->points.at(0))},{"territorialUnitId",V::str(label.territory?label.territory->id:"")},{"source",webSourceValue(label.source)}});
    if(label.sourcePlaceId)row.object["sourcePlaceId"]=V::str(*label.sourcePlaceId);
    if(label.metadata)row.object["metadata"]=codecjson::parse(*label.metadata);
    if(label.webFields)for(auto it=row.object.begin();it!=row.object.end();) {
        if(!label.webFields->count(it->first))it=row.object.erase(it);else ++it;
    }
    return row;
}
template<class Content> V webFeature(const ProjectDocument& d,const Content& value,V props,const Geometry* supplied=nullptr) {
    const auto stored=d.geometries.get(value.geometry);const auto shape=supplied?supplied:stored.get();require(shape,"INVALID_CONTENT_GEOMETRY");
    return object({{"type",V::str("Feature")},{"id",V::str(value.id)},{"geometry",geometryValue(*shape)},{"properties",props}});
}
V webHydro(const ProjectDocument& d,const HydroFeature& value,const Geometry* supplied=nullptr) {
    auto props=object({{"name",V::str(value.name)},{"notes",V::str(value.notes)},{"category",V::str(value.kind)},
        {"locked",V::boolean(value.locked)},{"displayColor",colorValue(value.color)},{"source",webSourceValue(value.source)},
        {"pandolab_schema_version",V::num(1)},{"pandolab_domain",V::str("hydro")},{"pandolab_id",V::str(value.id)}});
    if(value.sourceFeatureId)props.object["sourceFeatureId"]=V::str(*value.sourceFeatureId);
    if(value.webPropertyFields)for(auto it=props.object.begin();it!=props.object.end();) {
        if(!value.webPropertyFields->count(it->first))it=props.object.erase(it);else ++it;
    }
    for(const auto& [key,item]:jsonObject(value.annotations).object) {
        require(!props.object.count(key),"DUPLICATE_HYDRO_PROPERTY_OWNER");props.object.emplace(key,item);
    }
    if constexpr(std::is_same_v<std::decay_t<decltype(value)>,HydroFeature>){
        if(!supplied)return object({{"type",V::str("Feature")},{"id",V::str(value.id)},{"geometry",V{}},{"properties",props}});
        return object({{"type",V::str("Feature")},{"id",V::str(value.id)},{"geometry",geometryValue(*supplied)},{"properties",props}});
    }else return webFeature(d,value,props,supplied);
}
template<class Content> V webInterval(const Content& value) {
    return object({{"id",V::str(value.id)},{"schemaVersion",V::num(3)},{"validFrom",value.validity.from?V::str(*value.validity.from):V{}},
        {"validTo",value.validity.to?V::str(*value.validity.to):V{}},{"metadata",webAnnotation(value.metadata)}});
}
V webDistributionLayer(const DistributionLayer& value) {
    auto row=webInterval(value);row.object["name"]=V::str(value.name);row.object["unit"]=V::str(value.unit);row.object["color"]=value.explicitColor?colorValue(value.color):V::str("");
    row.object["locked"]=V::boolean(value.locked);row.object["parentId"]=V::str(value.parentId.value_or(""));V groups=V::arr();
    for(const auto& group:value.groups)groups.array.push_back(V::str(group));row.object["groups"]=groups;
    row.object["valueScale"]=value.valueScale.manual?object({{"mode",V::str("manual")},{"min",V::num(value.valueScale.min)},{"max",V::num(value.valueScale.max)}}):object({{"mode",V::str("auto")}});return row;
}
V webDistributionEntry(const ProjectDocument& d,const DistributionEntry& value,const Geometry* supplied=nullptr) {
    auto row=webInterval(value);row.object["layerId"]=V::str(value.layerId);row.object["mode"]=V::str(value.territory?"territorial":"geometry");
    row.object["territorialUnitId"]=V::str(value.territory?value.territory->id:"");row.object["geometry"]=supplied?geometryValue(*supplied):value.geometry?geometryValue(*d.geometries.get(*value.geometry)):V{};
    row.object["value"]=V::num(value.value);row.object["certainty"]=V::str(value.certainty);return row;
}
V webPresentationFields(const ProjectDocument& d) {
    const auto presentationValues=webPresentationValue(d);auto settings=V::obj();
    auto layer=object({{"schemaVersion",V::num(6)},{"styles",field(presentationValues,"styles")},{"objectStyles",field(presentationValues,"objectStyles")},{"objectOrder",field(presentationValues,"objectOrder")}});
    if(presentationValues.object.count("overlayOrder"))layer.object["overlayOrder"]=field(presentationValues,"overlayOrder");
    for(const auto& entry:d.presentation.webPresentation.labelSettings)settings.object[entry.first.domain+":"+entry.first.id]=labelSettingsValue(entry.second);
    return object({{"layerPresentation",layer},
        {"labelSettings",settings},{"distributionSettings",field(presentationValues,"distributionSettings")}});
}
}
codecjson::Value webGeometryValue(const Geometry& geometry) {return geometryValue(geometry);}
namespace {
V webSnapshotValue(const ProjectDocument& d, bool includeTimeline) {
    auto root=currentWebHeader();for(const auto& [key,value]:jsonObject(d.exchangeMetadata).object)root.object[key]=value;
    validateHeader(root,d);root.object["format"]=V::str("pandolab-project-state");root.object["schemaVersion"]=V::num(ProjectVersion);root.object["documentId"]=V::str(d.documentId);
    V units=V::arr(),archive=V::arr(),labels=V::arr(),hydro=V::arr(),layers=V::arr(),entries=V::arr();
    for(const auto& u:d.units)units.array.push_back(webIdentity(d,u));
    for(const auto& [ref,shape]:d.geometries.versions()) {
        const auto allocation=d.geometryProvenance.inlineAllocations.find(ref);
        if(allocation!=d.geometryProvenance.inlineAllocations.end()&&!allocation->second.promoted)continue;
        auto row=V::obj();row.object["id"]=V::str(ref.id);row.object["version"]=V::num(ref.version);
        row.object["geojson"]=geometryValue(*shape);archive.array.push_back(std::move(row));
    }
    for(const auto& label:d.labels)labels.array.push_back(webLabel(d,label));
    for(const auto& value:d.hydro)hydro.array.push_back(webHydro(d,value));
    for(const auto& value:d.distributionLayers)layers.array.push_back(webDistributionLayer(value));
    for(const auto& value:d.distributionEntries)entries.array.push_back(webDistributionEntry(d,value));
    root.object["territorialEntities"]=std::move(units);
    if(includeTimeline)root.object["timelineRecords"]=timelineRecordsValue(d.timelineRecords);
    root.object["geometries"]=std::move(archive);root.object["labels"]=std::move(labels);root.object["hydroFeatures"]=std::move(hydro);
    root.object["distributionLayers"]=std::move(layers);root.object["distributionEntries"]=std::move(entries);
    auto presentation=webPresentationFields(d);
    for(auto& entry:presentation.object)root.object[entry.first]=std::move(entry.second);
    return root;
}
}
std::string webSnapshot(const ProjectSnapshot& snapshot, bool includeGeometryResources, bool includeTimeline) {
    const auto& document = snapshot.document(); // ProjectSnapshot only exposes admitted immutable state.
    auto root = webSnapshotValue(document, includeTimeline);
    if (includeGeometryResources&&!document.geometries.resources().empty()) {
        V rows = V::arr();
        for (const auto& [ref, resource]:document.geometries.resources()) {
            V row = V::obj(); row.object["id"] = V::str(ref.id); row.object["version"] = V::num(ref.version);
            row.object["type"] = V::str(resource.type); row.object["contentSha256"] = V::str(resource.contentSha256);
            row.object["decodedBytes"] = V::num(resource.decodedBytes); rows.array.push_back(std::move(row));
        }
        root.object["geometryResources"] = std::move(rows);
    }
    return root.encode();
}
}
