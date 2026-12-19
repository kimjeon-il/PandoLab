#include <pandolab/project.h>
#include "documentstate.h"

namespace pandolab {
const ProjectDocument& ProjectSnapshot::document() const noexcept { return state_->document; }
const DocumentIndex& ProjectSnapshot::index() const noexcept { return state_->index; }
bool ProjectSnapshot::matches(const Project& p) const noexcept {
    return instanceId_==p.instanceId() && revision_==p.revision() &&
        (timelineMonth_.empty()||timelineMonth_==p.timelineCursor()) && document().documentId==p.document().documentId;
}
}
