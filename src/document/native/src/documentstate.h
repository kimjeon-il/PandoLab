#pragma once
#include <pandolab/document.h>
#include <utility>
#include <set>
#include <algorithm>

namespace pandolab::detail {
// Construct at its final heap address. Views borrow this document, never a
// separate/movable candidate. A shared const state is the snapshot boundary.
struct DocumentState {
    ProjectDocument document;
    DocumentIndex index;
    const bool staticTimeline = true;

    DocumentState() = default; // unloaded Project only
    explicit DocumentState(ProjectDocument candidate, bool referenceOnlyGeometry = false)
        : document(std::move(candidate)), index(normalizeAndIndexDocument(document)), staticTimeline(isStaticTimeline(document))
    { requireStaticGeometry(referenceOnlyGeometry); }
    struct VerifiedResources {};
    // Only Project's verified geometry-resource admission/eviction may use
    // this path. Identities, bindings, declarations and content are unchanged.
    DocumentState(ProjectDocument candidate, const DocumentState& previous, VerifiedResources, bool referenceOnlyGeometry = false)
        :document(std::move(candidate)), index(previous.index), staticTimeline(previous.staticTimeline)
    { requireStaticGeometry(referenceOnlyGeometry); }
    void requireStaticGeometry(bool referenceOnlyGeometry) {
        if (!staticTimeline)return;
        if (referenceOnlyGeometry) return;
        for (const auto& unit : document.units) {
            const auto ref = territorialRef(unit.id);
            if (isRootGeneral(document, unit))
                document.geometries.requireReady({staticGeometryBinding(document, ref).geometryRef});
        }
    }
    DocumentState(const DocumentState&) = delete;
    DocumentState& operator = (const DocumentState&) = delete;
    DocumentState(DocumentState&&) = delete;
    DocumentState& operator = (DocumentState&&) = delete;
};
} // namespace pandolab::detail
