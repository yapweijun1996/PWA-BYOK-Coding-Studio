@echo off
rem Installs Microsoft C++ Build Tools. Rust needs a linker on Windows, even for WebAssembly builds,
rem because build scripts and proc-macros are compiled for your PC first.
rem Download is several GB. Needs an Administrator window; this file asks for one if needed.
setlocal

net session >nul 2>&1
if errorlevel 1 (
  echo Asking for Administrator rights...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

where winget >nul 2>&1
if errorlevel 1 (
  echo ERROR: winget not found. Install "Build Tools for Visual Studio 2022" manually with the "Desktop development with C++" workload.
  goto fail
)

echo Installing Visual Studio 2022 Build Tools with the C++ workload. This can take 10-30 minutes.
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-package-agreements --accept-source-agreements --override "--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended --passive --norestart"
if errorlevel 1 (
  echo.
  echo winget returned an error. If it says the package is already installed, open "Visual Studio Installer",
  echo choose Modify on Build Tools, and tick "Desktop development with C++".
  goto fail
)

echo.
echo DONE. Open a NEW terminal, then tell Claude "C++ tools ready".
pause
exit /b 0

:fail
echo.
echo SETUP FAILED. Copy the messages above and send them to Claude.
pause
exit /b 1
