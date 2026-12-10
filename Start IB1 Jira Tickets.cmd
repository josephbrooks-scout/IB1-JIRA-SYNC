@echo off
rem Double-click to start IB1 Jira Tickets on Windows. Keep the window open while you work.
setlocal
cd /d "%~dp0"
title IB1 Jira Tickets
echo IB1 Jira Tickets

where node >nul 2>nul || goto nonode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)" || goto nonode

where git >nul 2>nul || goto setup
if not exist .git goto setup
git pull --ff-only --quiet >nul 2>nul
if errorlevel 1 (echo Could not check for updates, using this copy.) else (echo Tool is up to date.)

:setup
node scripts\ib1-jira-setup.ts --if-needed || goto failed

call npm run jira:local:write -- --open
echo The app has stopped.
pause
exit /b 0

:nonode
echo Node.js 22.18 or newer is required. Install the LTS version from https://nodejs.org, then double-click this file again.
start "" https://nodejs.org
pause
exit /b 1

:failed
echo Setup did not finish.
pause
exit /b 1
