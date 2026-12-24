@echo off
setlocal
cd /d "%~dp0"
title Flamekeeper build

rem Usage: build.cmd   (version comes from package.json)
rem Builds the installer in C:\Build\Flamekeeper\electron\release. Without build.local.cmd it stops there.
rem build.local.cmd (yours, not in git) may set:
rem   set DEPLOY=<folder>       copies the installer there, the previous one goes to _versies\<version>
rem   set REPO=<owner>/<repo>   uploads it with latest.yml (needs gh); the same repo as "publish" in electron-builder.yml,
rem                             which is where every installed Flamekeeper looks for updates:
rem   build.cmd           as a prerelease (test build): only a Flamekeeper with Settings > Updates > Test builds on
rem                       gets it. Bump the version in package.json for each build you want it to update to.
rem   build.cmd release   as the release everyone gets (turns the test build of this version into it)
set "REPO="
set "DEPLOY="
if exist "%~dp0build.local.cmd" call "%~dp0build.local.cmd"
set SETUP=Flamekeeper-setup.exe
rem Builds in a copy off Google Drive: node_modules and build output never land on Drive, and G: cannot hold a
rem junction (not NTFS). C:\Build\Flamekeeper\electron on every PC; node_modules there stays between builds.
set WORK=C:\Build\Flamekeeper\electron

rem An old output folder inside the repo (before C:\Build) goes
if exist release rmdir /s /q release
robocopy "%~dp0." "%WORK%" /MIR /XD node_modules dist dist-electron release /XF build.local.cmd /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto :fail
cd /d "%WORK%"

for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "VERSION=%%v"

echo.
echo == Build %VERSION% in %WORK% ==
if exist release rmdir /s /q release
rem Quick when nothing changed; follows package-lock.json when it did
call npm install --no-audit --no-fund || goto :fail
call npm run test || goto :fail
call npm run build || goto :fail
call npx electron-builder --win --publish never || goto :fail

if not defined DEPLOY goto :upload
echo.
echo == To %DEPLOY% ==
if not exist "%DEPLOY%" mkdir "%DEPLOY%"
rem The previous installer moves to _versies\<its version>
set "OLDVER="
if exist "%DEPLOY%\%SETUP%" (
    for /f "delims=" %%v in ('powershell -NoProfile -Command "(Get-Item -LiteralPath '%DEPLOY%\%SETUP%').VersionInfo.ProductVersion"') do set "OLDVER=%%v"
)
if defined OLDVER (
    if not exist "%DEPLOY%\_versies\%OLDVER%" mkdir "%DEPLOY%\_versies\%OLDVER%"
    move /y "%DEPLOY%\%SETUP%" "%DEPLOY%\_versies\%OLDVER%\" >nul || goto :fail
    echo Previous installer %OLDVER% kept in _versies\%OLDVER%
)
copy /y "release\%SETUP%" "%DEPLOY%\" >nul || goto :fail

rem Nothing goes online without REPO in build.local.cmd
:upload
if not defined REPO goto :done
rem What is on GitHub for this version: none, true (a test build) or false (released)
set "PRE=none"
for /f "delims=" %%p in ('gh release view v%VERSION% --repo %REPO% --json isPrerelease -q .isPrerelease 2^>nul') do set "PRE=%%p"
set FILES="release\%SETUP%" "release\%SETUP%.blockmap" "release\latest.yml"
if /i "%~1"=="release" goto :release

echo.
echo == Test build v%VERSION% to %REPO% ==
if "%PRE%"=="false" (
    echo v%VERSION% is already released; raise the version in package.json for a new test build.
    goto :fail
)
if "%PRE%"=="none" (
    gh release create v%VERSION% --repo %REPO% --prerelease --title "Flamekeeper %VERSION% (test build)" --notes "Test build of Flamekeeper %VERSION%. Only Flamekeepers with Settings > Updates > Test builds on update to it." %FILES% || goto :fail
) else (
    gh release upload v%VERSION% --repo %REPO% --clobber %FILES% || goto :fail
)
goto :done

:release
echo.
echo == Release v%VERSION% to %REPO% ==
if "%PRE%"=="none" (
    gh release create v%VERSION% --repo %REPO% --latest --title "Flamekeeper %VERSION%" --notes "Flamekeeper %VERSION%" %FILES% || goto :fail
) else (
    gh release upload v%VERSION% --repo %REPO% --clobber %FILES% || goto :fail
    gh release edit v%VERSION% --repo %REPO% --prerelease=false --latest --title "Flamekeeper %VERSION%" --notes "Flamekeeper %VERSION%" || goto :fail
)

:done
echo.
echo ============================================
echo  Done: Flamekeeper %VERSION%
echo  Installer: %WORK%\release\%SETUP%
echo ============================================
exit /b 0

:fail
echo.
echo ============================================
echo  Build failed, see the messages above.
echo ============================================
exit /b 1
