#pragma once
#include <pandolab/geometryoperations.h>
namespace pandolab {
// Preserve deliberate full-world seams and subtract periodic hole copies before
// planar longitude-strip clipping. Input is never modified.
Geometry wrapPolygonGeometry(const Geometry&, const GeometryCancellation& = {});
}
