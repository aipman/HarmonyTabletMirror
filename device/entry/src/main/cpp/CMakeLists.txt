cmake_minimum_required(VERSION 3.16)
project(harmony_tablet_capture LANGUAGES CXX)

add_library(capture SHARED capture.cpp)
target_compile_features(capture PRIVATE cxx_std_17)
target_compile_options(capture PRIVATE -Wall -Wextra)
target_link_libraries(capture PRIVATE
    libace_napi.z.so
    libnative_avscreen_capture.so
    libnative_media_codecbase.so
    libnative_media_core.so
    libnative_media_venc.so
    libnative_window.so
    libnative_display_manager.so
)
