@echo off
title Claude Teams Monitor
echo.
echo  ========================================
echo   Claude Teams Monitor
echo   Press Ctrl+C or close window to exit
echo  ========================================
echo.

:: Check if node is available
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js not found! Please install Node.js first.
    echo Download: https://nodejs.org/
    pause
    exit /b 1
)

:: Install dependencies if needed
if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    echo.
)

:: Auto-detect Claude directory
if not defined CLAUDE_DIR (
    if exist "%USERPROFILE%\.claude" (
        set CLAUDE_DIR=%USERPROFILE%\.claude
    ) else if exist "%APPDATA%\claude" (
        set CLAUDE_DIR=%APPDATA%\claude
    )
)

echo Claude data dir: %CLAUDE_DIR%
echo Starting server on http://127.0.0.1:3456
echo.

:: Open browser
start http://127.0.0.1:3456

:: Start server
node server.js

:: When server exits (Ctrl+C), clean up
echo.
echo Server stopped. Goodbye!
timeout /t 2 >nul
