@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"
echo ==========================================
echo   音游街数据抓取
echo   Windows 版
echo ==========================================
echo.

rem ---- 找 Node：先看目录里自带的 runtime\，再找系统里的 ----
set "ARCH=%PROCESSOR_ARCHITECTURE%"
set "PLAT_ARCH=x64"
if /i "%ARCH%"=="ARM64" set "PLAT_ARCH=arm64"
set "BUNDLED=runtime\win32-%PLAT_ARCH%\node.exe"

set "NODE_EXE="
set "NODE_OLD="
set "NODE_SRC="
if exist "%BUNDLED%" call :check "%BUNDLED%" "目录自带 runtime"
if not defined NODE_EXE if exist "runtime\win32-x64\node.exe" call :check "runtime\win32-x64\node.exe" "目录自带 runtime"
if not defined NODE_EXE for /f "delims=" %%n in ('where node 2^>nul') do if not defined NODE_EXE call :check "%%n" "系统安装"
if not defined NODE_EXE call :check "C:\Program Files\nodejs\node.exe" "系统安装"
if not defined NODE_EXE call :check "%LOCALAPPDATA%\Programs\nodejs\node.exe" "系统安装"
if not defined NODE_EXE goto NONODE

echo   使用 Node: %NODE_EXE%  ^(%NODE_SRC%^)
echo.

if not exist fetch.mjs goto NOFILES
setlocal DisableDelayedExpansion
"%NODE_EXE%" fetch.mjs %*
if errorlevel 1 goto FETCHFAIL
pause
exit /b 0

rem 挑一个 Node：版本 >= 20.11（脚本用到 import.meta.dirname）
:check
if defined NODE_EXE exit /b
if not exist "%~1" exit /b
set "VER="
for /f "delims=" %%v in ('"%~1" -v 2^>nul') do set "VER=%%v"
if not defined VER exit /b
set "VER=!VER:v=!"
set "VER=!VER: =!"
for /f "tokens=1,2 delims=." %%a in ("!VER!") do (
  set "MAJ=%%a"
  set "MIN=%%b"
)
if not defined MIN set "MIN=0"
set /a MAJ=MAJ 2>nul
if not defined MAJ set "MAJ=0"
set /a MIN=MIN 2>nul
if not defined MIN set "MIN=0"
if !MAJ! GTR 20 (set "NODE_EXE=%~1" & set "NODE_SRC=%~2") else (
  if !MAJ! EQU 20 if !MIN! GEQ 11 (set "NODE_EXE=%~1" & set "NODE_SRC=%~2")
)
if not defined NODE_EXE if not defined NODE_OLD set "NODE_OLD=!VER!"
exit /b

:NONODE
echo [错误] 没找到可用的 Node.js（需要 20.11 或更新版本），目录里的 runtime\ 也是空的。
if defined NODE_OLD echo        找到的版本是 %NODE_OLD%，太旧了。
echo        离线机器上请把 runtime\win32-%PLAT_ARCH%\ 整个目录拷过来（一次就够）；
echo        有网的机器上跑：node scripts\fetch-runtime.mjs
pause
exit /b 1

:NOFILES
echo [错误] 当前目录缺 fetch.mjs，确认是在项目目录里运行的。
pause
exit /b 1

:FETCHFAIL
echo.
echo [错误] 抓取失败，看上面的报错。
echo        如果系统代理没还原，跑一次：run.bat --restore
pause
exit /b 1
