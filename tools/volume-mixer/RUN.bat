@echo off
chcp 65001 >nul
title Микшер громкости
cd /d "%~dp0"

set "PY="
where py >nul 2>nul
if not errorlevel 1 set "PY=py"
if not defined PY (
    where python >nul 2>nul
    if not errorlevel 1 set "PY=python"
)
if not defined PY goto nopython

"%PY%" -c "import sys" >nul 2>nul
if errorlevel 1 (
    where python >nul 2>nul
    if not errorlevel 1 set "PY=python"
)
"%PY%" -c "import sys" >nul 2>nul
if errorlevel 1 goto nopython

"%PY%" -c "import tkinter" >nul 2>nul
if errorlevel 1 goto notk

"%PY%" -c "import pycaw, comtypes, psutil" >nul 2>nul
if errorlevel 1 (
    echo Первый запуск: устанавливаю библиотеку pycaw, это займёт полминуты...
    "%PY%" -m pip install --upgrade pycaw
    if errorlevel 1 goto pipfail
)

"%PY%" "%~dp0VolumeMixer.py"
if errorlevel 1 (
    echo.
    echo Программа закрылась с ошибкой. Скопируй текст выше и пришли его мне.
    pause
)
exit /b 0

:nopython
echo.
echo Python не найден.
echo 1. Открой https://www.python.org/downloads/windows/
echo 2. Скачай "Windows installer (64-bit)" и запусти.
echo 3. В первом окне установки поставь галочку "Add python.exe to PATH".
echo 4. После установки запусти этот файл снова.
echo.
pause
exit /b 1

:notk
echo.
echo В этом Python нет tkinter - значит он из Microsoft Store.
echo Поставь Python с python.org (там tkinter есть) и запусти снова.
echo.
pause
exit /b 1

:pipfail
echo.
echo Не получилось поставить pycaw. Проверь интернет и попробуй ещё раз.
echo Можно вручную: открой командную строку в этой папке и выполни
echo     python -m pip install pycaw
echo.
pause
exit /b 1
