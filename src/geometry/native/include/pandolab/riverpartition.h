#pragma once
#include <pandolab/geometryoperations.h>
#include <pandolab/losslessjson.h>
namespace pandolab {
// Detached request/result values; callers own caching, revisions and transactions.
codecjson::Value riverPartitionOperation(const std::string& operation, const codecjson::Value& input, const GeometryCancellation& cancelled = {});
double riverSphericalAreaKm2(const Geometry&, const GeometryCancellation& cancelled = {});
}
