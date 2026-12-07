@echo off
setlocal
cd /d "%~dp0"
title svcntt-mov

rem Chay thang khong can menu:  start.bat 1 [--port 8090] [--host 0.0.0.0] [--no-open]
set "PYARGS=%2 %3 %4 %5 %6"

set "PY="
rem Kiem tra Python that (bo qua ban gia "python" cua Microsoft Store)
python -c "import sys" >nul 2>nul && set "PY=python"
if not defined PY py -3 -c "import sys" >nul 2>nul && set "PY=py -3"
if not defined PY (
  echo.
  echo  Khong tim thay Python tren may nay.
  echo  Cai Python 3.8 tro len: https://www.python.org/downloads/  ^(tick "Add Python to PATH"^)
  echo.
  pause
  goto :eof
)

if "%~1"=="1" goto run

:menu
cls
echo.
echo  ==============================================
echo                  SVCNTT-MOV
echo  ==============================================
echo.
echo    [1] Chay web                (http://localhost:8080)
echo    [2] Tao tai khoan moi
echo    [3] Dat lai mat khau / mo khoa tai khoan
echo    [4] Xem danh sach tai khoan
echo    [0] Thoat
echo.
choice /c 12340 /n /m "  Chon 1, 2, 3, 4 hoac 0: "
if errorlevel 5 goto :eof
if errorlevel 4 goto users
if errorlevel 3 goto passwd
if errorlevel 2 goto adduser
if errorlevel 1 goto run
goto :eof

:run
echo.
echo  Dang chay. Dong cua so nay hoac nhan Ctrl+C de dung.
echo.
%PY% server.py %PYARGS%
pause
goto :eof

:adduser
echo.
set "NAME="
set /p "NAME=  Ten dang nhap moi: "
if not defined NAME goto menu
choice /c ck /n /m "  Cap quyen quan tri? (c = co, k = khong): "
if errorlevel 2 (%PY% server.py adduser %NAME%) else (%PY% server.py adduser %NAME% --admin)
pause
goto menu

:passwd
echo.
set "NAME="
set /p "NAME=  Ten dang nhap can dat lai mat khau: "
if not defined NAME goto menu
%PY% server.py passwd %NAME%
pause
goto menu

:users
echo.
%PY% server.py users
echo.
pause
goto menu
