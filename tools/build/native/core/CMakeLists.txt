configure_file("${PANDOLAB_REPOSITORY_ROOT}/src/runtime/native/src/version.cpp.in" generated/version.cpp @ONLY)
file(READ "${PANDOLAB_REPOSITORY_ROOT}/config/core-source-roots.json" pin_root_configuration)
string(JSON pin_root_count LENGTH "${pin_root_configuration}" roots)
math(EXPR pin_root_last "${pin_root_count}-1")
set(PANDOLAB_NATIVE_PIN_ROOTS "")
foreach(pin_root_index RANGE 0 ${pin_root_last})
    string(JSON pin_root GET "${pin_root_configuration}" roots ${pin_root_index})
    list(APPEND PANDOLAB_NATIVE_PIN_ROOTS "${PANDOLAB_REPOSITORY_ROOT}/${pin_root}")
endforeach()
set(PANDOLAB_CORE_PIN_INPUTS "${PANDOLAB_REPOSITORY_ROOT}/config/core-source-roots.json")
foreach(pin_root IN LISTS PANDOLAB_NATIVE_PIN_ROOTS)
    file(GLOB_RECURSE pin_files CONFIGURE_DEPENDS "${pin_root}/*.cpp" "${pin_root}/*.h" "${pin_root}/*.hpp" "${pin_root}/*.cpp.in" "${pin_root}/*.h.in" "${pin_root}/*.cmake" "${pin_root}/CMakeLists.txt")
    list(APPEND PANDOLAB_CORE_PIN_INPUTS ${pin_files})
endforeach()
list(SORT PANDOLAB_CORE_PIN_INPUTS)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${PANDOLAB_CORE_PIN_INPUTS})
set(PANDOLAB_CORE_PIN_LINES "")
foreach(pin_input IN LISTS PANDOLAB_CORE_PIN_INPUTS)
    file(RELATIVE_PATH pin_path "${PANDOLAB_REPOSITORY_ROOT}" "${pin_input}")
    file(READ "${pin_input}" pin_contents)
    string(REPLACE "\r\n" "\n" pin_contents "${pin_contents}")
    string(SHA256 pin_hash "${pin_contents}")
    string(APPEND PANDOLAB_CORE_PIN_LINES "${pin_path}\n${pin_hash}\n")
endforeach()
string(SHA256 PANDOLAB_CORE_SOURCE_SHA256 "${PANDOLAB_CORE_PIN_LINES}")
set(PANDOLAB_CORE_SOURCE_SHA256 "${PANDOLAB_CORE_SOURCE_SHA256}" PARENT_SCOPE)
if(NOT EMSCRIPTEN)
    find_package(ZLIB REQUIRED)
endif()

add_library(pandolab_core STATIC
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/hydroformat.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/hydroviewport.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/project.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/presentation.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/document.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/geometryprovenance.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/temporal.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/placenames.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/timeline-records.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/timeline-resolver.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/timeline-storage.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/losslessjson.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/projectcodec.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/projectcodec-write.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/projectcodec-digest.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/webstorage.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/document-session.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/geopackagegeometry.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/giszip.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/content.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/geometrypredicates.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/polygonwrapping.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/polygonclipping.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/planargraph.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/riverpartition.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/referenceimage.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/map/native/src/mapprojection.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/referencetracing.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/referenceboundaries.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/sphericalpolygon.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarychain.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarypacket.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarycontact.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundaryoverlap.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/rendering/native/src/polygonmesh.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundaryrefinement.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarysplit.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/countrycontact.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/geometry-equality.cpp"
  "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/webtext.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/src/snapshot.cpp"
    "${CMAKE_CURRENT_BINARY_DIR}/generated/version.cpp"
)
add_library(PandoLab::Core ALIAS pandolab_core)

target_include_directories(pandolab_core PUBLIC
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/include"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/include"
    "${PANDOLAB_REPOSITORY_ROOT}/src/map/native/include"
    "${PANDOLAB_REPOSITORY_ROOT}/src/rendering/native/include"
    "${PANDOLAB_REPOSITORY_ROOT}/src/data/native/include"
    "${PANDOLAB_REPOSITORY_ROOT}/src/runtime/native/include"
)
target_include_directories(pandolab_core PRIVATE
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/vendor/earcut")
target_compile_features(pandolab_core PUBLIC cxx_std_17)
if(MSVC)
    target_compile_options(pandolab_core PUBLIC /utf-8)
endif()
if(EMSCRIPTEN)
    target_compile_options(pandolab_core PUBLIC "-sUSE_ZLIB=1" -fwasm-exceptions)
    target_link_options(pandolab_core PUBLIC "-sUSE_ZLIB=1" -fwasm-exceptions)
else()
    target_link_libraries(pandolab_core PUBLIC ZLIB::ZLIB)
endif()
set_target_properties(pandolab_core PROPERTIES POSITION_INDEPENDENT_CODE ON)
if(EMSCRIPTEN OR CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(pandolab_core PUBLIC
        "-ffile-prefix-map=${PANDOLAB_REPOSITORY_ROOT}=/pando"
        "-fdebug-prefix-map=${PANDOLAB_REPOSITORY_ROOT}=/pando")
endif()


# Match historical JS multiplication order for near-collinear source edges.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/riverpartition.cpp" "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/planargraph.cpp" "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/polygonwrapping.cpp" "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/polygonclipping.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/data/native/src/referenceimage.cpp" "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/referencetracing.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarycontact.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# Source segment projections and gap coordinates match unfused JS double operations.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundaryoverlap.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# The projected stroke vertices must use the same intermediate rounding in
# all native compilers and the WASM target (no fused multiply-add).
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundaryrefinement.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# Preserve JS intermediate floating point steps for contact split ordering.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarysplit.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# Match V8's source-edge projections across native and WASM targets.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/countrycontact.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# Owner-group chains, seam division, refinement and dash phase use the same
# strict intermediate double operations in Qt, GCC/Clang and Emscripten.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/src/boundarypacket.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")

# Fill projection and shared-edge subdivision use identical double operations
# in Qt, GCC/Clang and Emscripten, including projected-area validation.
set_source_files_properties("${PANDOLAB_REPOSITORY_ROOT}/src/rendering/native/src/polygonmesh.cpp" PROPERTIES COMPILE_OPTIONS
    "$<$<CXX_COMPILER_ID:MSVC>:/fp:strict>;$<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-ffp-contract=off>")
