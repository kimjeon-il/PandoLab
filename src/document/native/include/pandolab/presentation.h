#pragma once
#include <map>
#include <limits>
#include <optional>
#include <set>
#include <string>
#include <tuple>
#include <vector>

namespace pandolab {
struct ProjectDocument;
struct Point { double x, y; };
struct ObjectRef {
    std::string domain, id;
    bool operator<(const ObjectRef& b) const { return std::tie(domain, id)<std::tie(b.domain, b.id); }
    bool operator==(const ObjectRef& b) const { return domain==b.domain && id==b.id; }
    bool operator!=(const ObjectRef& b) const { return !(*this==b); }
};
enum class UnitKind;
struct PresentationStyle {
    std::optional<bool> boundaryVisible, labelsVisible;
    std::optional<double> boundaryWidth;
    std::optional<std::string> blendMode;
    std::optional<bool> colorVisible;
    bool operator==(const PresentationStyle& b) const {
        return boundaryVisible==b.boundaryVisible && labelsVisible==b.labelsVisible && boundaryWidth==b.boundaryWidth && blendMode==b.blendMode && colorVisible==b.colorVisible;
    }
};
struct LabelSettings {
    std::optional<double> priority, minZoom, maxZoom;
    std::optional<Point> manualPosition;
    bool pinned = false;
    std::string collisionGroup = "map";
    std::string annotations = "{}";
    std::optional<std::set<std::string>> webFields;
    bool webMinZoomNull = false;
    bool operator==(const LabelSettings& b) const;
};
std::set<std::string> labelSettingsWebFields(const LabelSettings&);
enum class DistributionRenderMode { Overlap, Single };
struct DistributionSettings {
    DistributionRenderMode renderMode = DistributionRenderMode::Overlap;
    std::string activeLayerId;
    bool boundaryVisible = true;
    bool operator==(const DistributionSettings& b) const { return renderMode==b.renderMode&&activeLayerId==b.activeLayerId&&boundaryVisible==b.boundaryVisible; }
};
struct DistributionValueScale {
    bool manual = false;
    double min = 0, max = 1;
    bool operator==(const DistributionValueScale& b) const { return manual==b.manual&&(!manual||(min==b.min&&max==b.max)); }
};
struct WebPresentation {
    std::map<std::string, bool> visibility;
    std::map<std::string, std::map<std::string, bool>> itemVisibility;
    std::map<std::string, PresentationStyle> styles, objectStyles;
    std::vector<std::string> objectOrder;
    std::vector<std::string> overlayOrder;
    bool overlayOrderPresent = true;
    std::map<ObjectRef, LabelSettings> labelSettings;
    DistributionSettings distributionSettings;
    bool operator==(const WebPresentation& b) const {
        return visibility==b.visibility && itemVisibility==b.itemVisibility && styles==b.styles && objectStyles==b.objectStyles && objectOrder==b.objectOrder && overlayOrder==b.overlayOrder && overlayOrderPresent==b.overlayOrderPresent && labelSettings==b.labelSettings && distributionSettings==b.distributionSettings;
    }
};
std::string territorialPresentationKey(const std::string& entityId);
void validatePresentation(const ProjectDocument&);
}
