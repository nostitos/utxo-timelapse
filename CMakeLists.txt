# see https://github.com/rvarago/modern-cmake-template
cmake_minimum_required(VERSION 3.13)
set(CMAKE_CXX_STANDARD 17)

project(buv)

# generate compile_commands.json
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

SET(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -pthread")

# use ccache, needs to be done before add_executable
find_program(CCACHE_PROGRAM ccache)
if(CCACHE_PROGRAM)
    SET(CMAKE_CXX_COMPILER_LAUNCHER "${CCACHE_PROGRAM}")
endif(CCACHE_PROGRAM)

# configuration see .clang-tidy
#if(CMAKE_CXX_COMPILER_ID MATCHES "Clang")
#    find_program(CLANG_TIDY_PROGRAM NAMES clang-tidy)
#    if(CLANG_TIDY_PROGRAM)
#        set(CMAKE_CXX_CLANG_TIDY "${CLANG_TIDY_PROGRAM}")
#    endif()
#endif()


add_executable(${PROJECT_NAME} "")

# required for date to compile with tz.cpp
#target_compile_options(${PROJECT_NAME} PRIVATE "-DHAS_UNCAUGHT_EXCEPTIONS=1" "-DHAS_REMOTE_API=0")

# needs OpenCV: the HUD draws with core, imgproc and freetype. On Apple, where the unit directory
# (OpenCVTest's highgui) is excluded, only those are linked, so Homebrew updates to OpenCV's codec
# and video dependencies (OpenEXR, FFmpeg) cannot stop buv from loading.
if(APPLE)
    find_package(OpenCV REQUIRED COMPONENTS core imgproc freetype)
else()
    find_package(OpenCV REQUIRED)
endif()
MESSAGE(STATUS "OpenCV ${OpenCV_VERSION}")
target_link_libraries(${PROJECT_NAME} ${OpenCV_LIBS})

add_subdirectory(src)

target_sources(${PROJECT_NAME} PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/.clang-tidy)
