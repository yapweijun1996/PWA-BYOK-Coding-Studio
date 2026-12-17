@echo off
rem Installs the Rust toolchain needed for crates/studio-core (Rust -> WebAssembly).
rem Safe to run more than once: finished steps are skipped.
setlocal
cd /d "%~dp0.."

echo ==== Step 1/4: Rust (rustup) ====
if exist "%USERPROFILE%\.cargo\bin\rustup.exe" goto have_rustup
where winget >nul 2>&1
if errorlevel 1 (
  echo ERROR: winget not found. Install Rust manually from https://rustup.rs then run this file again.
  goto fail
)
winget install --id Rustlang.Rustup -e --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
  echo ERROR: winget could not install Rustup.
  goto fail
)
:have_rustup
rem The current window does not see the new PATH yet, so add cargo's folder here.
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
if not exist "%USERPROFILE%\.cargo\bin\rustup.exe" (
  echo ERROR: rustup.exe not found in %USERPROFILE%\.cargo\bin
  goto fail
)

echo.
echo ==== Step 2/4: stable toolchain + wasm32 target ====
rustup toolchain install stable
if errorlevel 1 goto fail
rustup default stable
if errorlevel 1 goto fail
rustup target add wasm32-unknown-unknown
if errorlevel 1 goto fail

echo.
echo ==== Step 3/4: wasm-pack (prebuilt binary through npm, no C++ tools needed) ====
call npm install --save-dev wasm-pack
if errorlevel 1 goto fail

echo.
echo ==== Step 4/4: check optional C++ build tools ====
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "VCFOUND="
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%i in (`"%VSWHERE%" -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VCFOUND=%%i"
)
if defined VCFOUND (
  echo C++ build tools found. Native "cargo test" will work.
) else (
  echo NOTE: C++ build tools not found. Rust on Windows needs them for ANY cargo build, including WASM.
  echo       Run scripts\install-cpp-build-tools.bat ^(several GB, needs admin^).
)

echo.
echo ==== Versions ====
rustc --version
cargo --version
rustup target list --installed
call npx wasm-pack --version

echo.
echo DONE. Open a NEW terminal so PATH is updated, then tell Claude "Rust ready".
pause
exit /b 0

:fail
echo.
echo SETUP FAILED. Copy the messages above and send them to Claude.
pause
exit /b 1
