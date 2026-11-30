@echo off
setlocal EnableDelayedExpansion
title Robowski Helper

REM ============================================================================
REM Double-click to start the Robowski Status Helper silently in the background.
REM This window briefly confirms it started without errors, then closes itself.
REM Use stop_robot_helper_windows.bat whenever you want to stop it.
REM
REM 1-time setup files in this same folder:
REM   - server_url.txt  : Your Personal Lab PC URL (e.g. https://your-pc.ts.net)
REM   - relay_token.txt : Shared secret matching relay_token.txt on Personal PC
REM   - robot_pin.txt   : Save your 6+ character PIN on your Personal PC
REM ============================================================================

REM Optional: paste the folder where your main.py lives inside the quotes below
REM (for example: set "ROBOWSKI_MAIN_FOLDER=C:\Users\Lab\robowski\zeus-pipetter").
REM Leave blank to let the helper find main.py automatically on this PC.
set "ROBOWSKI_MAIN_FOLDER="

REM Optional: if you use a specific Conda/venv Python, paste python.exe path here.
REM Leave blank to auto-detect Python automatically.
set "PYTHON_EXE="

set "SCRIPT_DIR=%~dp0"
set "PID_FILE=%SCRIPT_DIR%robot_helper.pid"
set "LOG_FILE=%SCRIPT_DIR%robot_helper.log"
set "ROBOWSKI_MAIN_FOLDER=%ROBOWSKI_MAIN_FOLDER:"=%"
set "PYTHON_EXE=%PYTHON_EXE:"=%"
if not "!ROBOWSKI_MAIN_FOLDER!"=="" set "ROBOWSKI_REPO_PATH=!ROBOWSKI_MAIN_FOLDER!"

REM --- Check if the helper is already running ---
if exist "%PID_FILE%" (
    set /p OLD_PID=<"%PID_FILE%"
    if not "!OLD_PID!"=="" (
        tasklist /FI "PID eq !OLD_PID!" 2>nul | findstr /R /C:" !OLD_PID! " >nul
        if !ERRORLEVEL!==0 (
            echo.
            echo ======================================================
            echo   Robowski Helper is ALREADY running in the background!
            echo   ^(PID !OLD_PID! - use stop_robot_helper_windows.bat to stop^)
            echo ======================================================
            timeout /t 3 >nul
            exit /b 0
        )
    )
    del /f /q "%PID_FILE%" >nul 2>nul
)

REM --- Auto-detect a real working Python (preferring the Robowski Conda/venv env) ---
if not "!PYTHON_EXE!"=="" goto :launch_helper

REM 1. Check .venv / venv inside ROBOWSKI_MAIN_FOLDER (or robowski_folder.txt)
set "HINT_DIR=!ROBOWSKI_MAIN_FOLDER!"
for %%F in ("%SCRIPT_DIR%robowski_folder.txt" "%SCRIPT_DIR%robowski_folder.txt.txt" "%SCRIPT_DIR%robowski_repo.txt") do (
    if "!HINT_DIR!"=="" if exist "%%~F" (
        for /f "usebackq delims=" %%L in ("%%~F") do (
            if "!HINT_DIR!"=="" set "HINT_DIR=%%L"
        )
        set "HINT_DIR=!HINT_DIR:"=!"
    )
)
if not "!HINT_DIR!"=="" (
    for %%V in (
        "!HINT_DIR!\.venv\Scripts\python.exe"
        "!HINT_DIR!\venv\Scripts\python.exe"
        "!HINT_DIR!\..\.venv\Scripts\python.exe"
        "!HINT_DIR!\..\venv\Scripts\python.exe"
    ) do (
        if "!PYTHON_EXE!"=="" if exist "%%~V" set "PYTHON_EXE=%%~V"
    )
)

REM 2. Check Conda environments first, preferring one that already has pyserial (used by Zeus/Robowski)
if "!PYTHON_EXE!"=="" (
    for %%R in (
        "%USERPROFILE%\anaconda3\envs"
        "%USERPROFILE%\miniconda3\envs"
        "%USERPROFILE%\AppData\Local\Continuum\anaconda3\envs"
        "C:\ProgramData\Anaconda3\envs"
        "C:\ProgramData\miniconda3\envs"
        "C:\Anaconda3\envs"
    ) do (
        if exist "%%~R" (
            for /d %%E in ("%%~R\*") do (
                if "!PYTHON_EXE!"=="" if exist "%%~E\python.exe" (
                    "%%~E\python.exe" -c "import serial" >nul 2>nul
                    if !ERRORLEVEL!==0 set "PYTHON_EXE=%%~E\python.exe"
                )
            )
        )
    )
)

REM 3. Check PATH and standard Anaconda/Python installs (preferring one with pyserial)
set "FALLBACK_PYTHON="
if "!PYTHON_EXE!"=="" (
    for /f "delims=" %%P in ('where python 2^>nul') do (
        echo %%P | findstr /I "WindowsApps" >nul
        if errorlevel 1 (
            if "!FALLBACK_PYTHON!"=="" set "FALLBACK_PYTHON=%%P"
            if "!PYTHON_EXE!"=="" (
                "%%P" -c "import serial" >nul 2>nul
                if !ERRORLEVEL!==0 set "PYTHON_EXE=%%P"
            )
        )
    )
)

if "!PYTHON_EXE!"=="" (
    for %%C in (
        "%USERPROFILE%\anaconda3\python.exe"
        "%USERPROFILE%\miniconda3\python.exe"
        "%USERPROFILE%\AppData\Local\Continuum\anaconda3\python.exe"
        "C:\ProgramData\Anaconda3\python.exe"
        "C:\ProgramData\miniconda3\python.exe"
        "C:\Anaconda3\python.exe"
        "C:\Python312\python.exe"
        "C:\Python311\python.exe"
        "C:\Python310\python.exe"
        "C:\Python39\python.exe"
    ) do (
        if exist "%%~C" (
            if "!FALLBACK_PYTHON!"=="" set "FALLBACK_PYTHON=%%~C"
            if "!PYTHON_EXE!"=="" (
                "%%~C" -c "import serial" >nul 2>nul
                if !ERRORLEVEL!==0 set "PYTHON_EXE=%%~C"
            )
        )
    )
)

if "!PYTHON_EXE!"=="" if not "!FALLBACK_PYTHON!"=="" set "PYTHON_EXE=!FALLBACK_PYTHON!"

if "!PYTHON_EXE!"=="" (
    for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do (
        if "!PYTHON_EXE!"=="" if exist "%%D\python.exe" set "PYTHON_EXE=%%D\python.exe"
    )
)

if "!PYTHON_EXE!"=="" (
    where py >nul 2>nul
    if !ERRORLEVEL!==0 (
        for /f "delims=" %%P in ('py -3 -c "import sys; print(sys.executable)" 2^>nul') do (
            if "!PYTHON_EXE!"=="" set "PYTHON_EXE=%%P"
        )
    )
)

:launch_helper
if "!PYTHON_EXE!"=="" (
    echo.
    echo [ERROR] Could not find Python automatically on this PC.
    echo Right-click start_robot_helper_windows.bat ^> Edit, and paste your
    echo python.exe path into PYTHON_EXE= at the top of the file.
    echo.
    pause
    exit /b 1
)

REM Prefer pythonw.exe right next to python.exe so it stays 100%% invisible
set "LAUNCH_EXE=%PYTHON_EXE%"
for %%F in ("%PYTHON_EXE%") do (
    if exist "%%~dpFpythonw.exe" set "LAUNCH_EXE=%%~dpFpythonw.exe"
)

set "AGENT_SCRIPT=%SCRIPT_DIR%robot_pc_agent.py"
if not exist "%AGENT_SCRIPT%" (
    echo.
    echo [ERROR] robot_pc_agent.py was not found in: %SCRIPT_DIR%
    echo Copy robot_pc_agent.py, robot_safety.py, and robowski_script_runner.py into this folder.
    echo.
    pause
    exit /b 1
)
if not exist "%SCRIPT_DIR%robot_safety.py" (
    echo.
    echo [ERROR] robot_safety.py was not found in: %SCRIPT_DIR%
    echo Copy robot_safety.py from python_backend/ into this same folder and try again.
    echo.
    pause
    exit /b 1
)
if exist "%LOG_FILE%" del /f /q "%LOG_FILE%" >nul 2>nul

echo Using Python: !PYTHON_EXE!
echo Starting Robowski Helper in the background...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$q=[char]34; Start-Process -FilePath $env:LAUNCH_EXE -ArgumentList ($q + $env:AGENT_SCRIPT + $q + ' --background') -WorkingDirectory $env:SCRIPT_DIR -WindowStyle Hidden"

REM Wait briefly and verify the helper actually started and stayed alive
set "STARTED_PID="
for /L %%I in (1,1,6) do (
    if "!STARTED_PID!"=="" (
        timeout /t 1 /nobreak >nul
        if exist "%PID_FILE%" (
            set /p STARTED_PID=<"%PID_FILE%"
        )
    )
)

if not "%STARTED_PID%"=="" (
    tasklist /FI "PID eq %STARTED_PID%" 2>nul | findstr /R /C:" %STARTED_PID% " >nul
    if !ERRORLEVEL!==0 (
        echo.
        echo ======================================================
        echo   OK! Robowski Helper started without errors.
        echo   It is now running invisibly in the background.
        echo   Use stop_robot_helper_windows.bat anytime to stop.
        echo ======================================================
        echo.
        echo ^(This confirmation window will close in 3 seconds...^)
        timeout /t 3 >nul
        exit /b 0
    )
)

echo.
echo ======================================================
echo   ERROR: Robowski Helper could not start!
echo ======================================================
if exist "%LOG_FILE%" (
    echo.
    type "%LOG_FILE%"
) else (
    echo Tried running: "%LAUNCH_EXE%" "%AGENT_SCRIPT%" --background
    echo Running quick diagnostic with console Python:
    echo.
    "!PYTHON_EXE!" "!AGENT_SCRIPT!" --help
    if !ERRORLEVEL!==0 (
        echo.
        echo Note: Python imported robot_pc_agent.py cleanly, so check robot_safety.py version or antivirus/PowerShell policy.
    )
)
echo.
pause
exit /b 1
