#include <pandolab/document.h>
#include <pandolab/timeline-resolver.h>
#include <pandolab/losslessjson.h>
#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace pandolab {
std::set<std::string> labelSettingsWebFields(const LabelSettings& value) {
    return value.webFields?*value.webFields:std::set<std::string>{"priority","minZoom","maxZoom","manualPosition","pinned","collisionGroup"};
}
bool LabelSettings::operator==(const LabelSettings& b) const {
    const auto point=[](const std::optional<Point>& p){return p?std::make_tuple(true,p->x,p->y):std::make_tuple(false,0.,0.);};
    return priority==b.priority&&minZoom==b.minZoom&&maxZoom==b.maxZoom&&point(manualPosition)==point(b.manualPosition)&&pinned==b.pinned&&collisionGroup==b.collisionGroup&&annotations==b.annotations&&labelSettingsWebFields(*this)==labelSettingsWebFields(b)&&webMinZoomNull==b.webMinZoomNull;
}
std::string territorialPresentationKey(const std::string& id) { return "territorial:entity:"+id; }
void validatePresentation(const ProjectDocument& d) {
    const auto& p=d.presentation.webPresentation;
    std::set<std::string> keys;for(const auto& unit:d.units)keys.insert(territorialPresentationKey(unit.id));
    for(const auto& [key,style]:p.objectStyles)if(!keys.count(key))throw std::invalid_argument("DANGLING_REF: object presentation");
    const std::string prefix="territorial:entity:";
    std::set<std::string> order;for(const auto& key:p.objectOrder)if(key.rfind(prefix,0)!=0||key.size()==prefix.size()||!order.insert(key).second)throw std::invalid_argument("INVALID_PRESENTATION_ORDER");
    if(!p.overlayOrderPresent&&!p.overlayOrder.empty())throw std::invalid_argument("INVALID_OVERLAY_ORDER");
    std::set<std::string> overlays;for(const auto& group:p.overlayOrder)if((group!="distributions"&&group!="objects")||!overlays.insert(group).second)throw std::invalid_argument("INVALID_OVERLAY_ORDER");
    for(const auto* styles:{&p.styles,&p.objectStyles})for(const auto& [key,s]:*styles) {
        if((s.boundaryWidth&&*s.boundaryWidth!=1)||(s.blendMode&&*s.blendMode!="normal"&&*s.blendMode!="multiply"))throw std::invalid_argument("INVALID_PRESENTATION_STYLE");
    }
    for(const auto& entry:p.labelSettings) {
        const auto& ref=entry.first;const auto& s=entry.second;
        const auto annotations=codecjson::parse(s.annotations);
        if(annotations.kind!=codecjson::Value::Object)throw std::invalid_argument("INVALID_LABEL_SETTINGS_ANNOTATIONS");
        for(const auto* key:{"priority","minZoom","maxZoom","manualPosition","pinned","collisionGroup"})if(annotations.object.count(key))throw std::invalid_argument("DUPLICATE_LABEL_SETTINGS_OWNER");
        const bool owner=ref.domain=="territorial"?std::any_of(d.units.begin(),d.units.end(),[&](const auto& u){return u.id==ref.id;}):ref.domain=="label"&&std::any_of(d.labels.begin(),d.labels.end(),[&](const auto& label){return label.id==ref.id;});
        if(!owner)throw std::invalid_argument("DANGLING_REF: label settings");
        auto finite=[](const auto& v){return !v||std::isfinite(*v);};
        const bool validMax=!s.maxZoom||std::isfinite(*s.maxZoom)||*s.maxZoom==INFINITY;
        if((ref.domain!="territorial"&&ref.domain!="label")||!finite(s.priority)||!finite(s.minZoom)||!validMax||
           (s.minZoom&&s.maxZoom&&*s.minZoom>*s.maxZoom)||s.collisionGroup.empty()||
           (s.manualPosition&&(!std::isfinite(s.manualPosition->x)||!std::isfinite(s.manualPosition->y))))throw std::invalid_argument("INVALID_LABEL_SETTINGS");
    }
}
}
