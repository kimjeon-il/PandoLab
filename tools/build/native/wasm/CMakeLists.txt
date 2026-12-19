set(shared_bindings
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/bindings/session-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/bindings/calculation-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/bindings/timeline-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/bindings/polygon-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/document/native/bindings/place-bindings.cpp"

)
add_executable(pandolab_wasm ${shared_bindings})
add_executable(pando_tools_wasm ${shared_bindings}
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/bindings/boundary-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/rendering/native/bindings/mesh-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/bindings/river-bindings.cpp"
    "${PANDOLAB_REPOSITORY_ROOT}/src/geometry/native/bindings/reference-bindings.cpp"
)
target_compile_definitions(pando_tools_wasm PRIVATE PANDO_TOOL_BINDINGS=1)
set_target_properties(pando_tools_wasm PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/tools")
# Preserve the existing factory inputs, including the integrity-verified wasmBinary.
# Emscripten 6 removes wasmBinary from its default incoming API list.
set(PANDOLAB_WASM_INCOMING_MODULE_JS_API
    ENVIRONMENT GL_MAX_TEXTURE_IMAGE_UNITS SDL_canPlayWithWebAudio SDL_numSimultaneouslyQueuedBuffers INITIAL_MEMORY
    wasmMemory arguments buffer canvas doNotCaptureKeyboard
    dynamicLibraries elementPointerLock extraStackTrace forcedAspectRatio instantiateWasm
    keyboardListeningElement freePreloadedMediaOnUse loadSplitModule locateFile logReadFiles
    mainScriptUrlOrBlob mem monitorRunDependencies noExitRuntime noInitialRun
    onAbort onCustomMessage onExit onFree onFullScreen
    onMalloc onRealloc onRuntimeInitialized postMainLoop postRun
    preInit preMainLoop preRun preinitializedWebGLContext preloadPlugins
    print printErr setStatus statusMessage stderr
    stdin stdout thisProgram wasm wasmBinary
    websocket
)
list(JOIN PANDOLAB_WASM_INCOMING_MODULE_JS_API "," PANDOLAB_WASM_INCOMING_MODULE_JS_API)
foreach(target IN ITEMS pandolab_wasm pando_tools_wasm)
    target_link_libraries(${target} PRIVATE PandoLab::Core)
    target_compile_options(${target} PRIVATE -fwasm-exceptions)
    target_compile_definitions(${target} PRIVATE
        PANDOLAB_CORE_SOURCE_SHA256="${PANDOLAB_CORE_SOURCE_SHA256}")
    target_link_options(${target} PRIVATE
        --bind --no-entry -fwasm-exceptions
        "-sMODULARIZE=1" "-sEXPORT_ES6=1"
        "-sEXPORT_NAME=createPandoLabCore"
        "-sENVIRONMENT=web,worker,node"
        "-sINCOMING_MODULE_JS_API=${PANDOLAB_WASM_INCOMING_MODULE_JS_API}"
        "-sALLOW_MEMORY_GROWTH=1"
        "-sINITIAL_MEMORY=16777216" "-sMAXIMUM_MEMORY=536870912"
        "-sFILESYSTEM=0")
    set_target_properties(${target} PROPERTIES OUTPUT_NAME pandolab-core SUFFIX .js)
endforeach()
