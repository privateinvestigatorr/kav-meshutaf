@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0" || exit /b 1

rem Choose the local demo or a fresh WhatsApp test instance.
if "%~1"=="" (
    set "LINK_MODE=demo"
    if not defined HOST_PORT set "HOST_PORT=3000"
) else if /i "%~1"=="whatsapp" (
    set "LINK_MODE=whatsapp"
    if not defined HOST_PORT set "HOST_PORT=3001"
) else (
    echo Usage: start.cmd [whatsapp]
    exit /b 2
)
set "APP_ENV=development"
set "APP_ORIGIN=http://localhost:!HOST_PORT!"
set "KAV_ENV_FILE=.env.!LINK_MODE!"
set "COMPOSE_PROJECT_NAME="
set "POSTGRES_PASSWORD="

docker info --format "{{.OSType}}" >nul 2>&1
if errorlevel 1 (
    echo Open Docker Desktop and wait for Docker to start.
    exit /b 1
)

rem Save a random database password and a project name for this checkout.
if not exist "!KAV_ENV_FILE!" (
    powershell.exe -NoProfile -NonInteractive -Command ^
        "$projectName = 'kav-' + $env:LINK_MODE + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8);" ^
        "$password = [guid]::NewGuid().ToString('N');" ^
        "$settings = @('COMPOSE_PROJECT_NAME=' + $projectName; 'POSTGRES_PASSWORD=' + $password; 'LINK_MODE=' + $env:LINK_MODE; 'APP_ENV=development'; 'APP_ORIGIN=' + $env:APP_ORIGIN; 'HOST_PORT=' + $env:HOST_PORT);" ^
        "New-Item -Path $env:KAV_ENV_FILE -ItemType File -Value ($settings -join [Environment]::NewLine) -ErrorAction Stop | Out-Null"
    if errorlevel 1 exit /b 1
)

rem Wait for the database and app, then create any missing test accounts.
docker compose --env-file "!KAV_ENV_FILE!" -f compose.yaml up -d --build --wait --wait-timeout 180 || exit /b 1
docker compose --env-file "!KAV_ENV_FILE!" -f compose.yaml exec -T app python -m accounts setup-local || exit /b 1
echo Open !APP_ORIGIN! to sign in.
exit /b 0
