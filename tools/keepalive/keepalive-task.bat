@echo off
chcp 65001 >nul
rem ===================================================================
rem  Render 保活 - Windows 计划任务注册脚本
rem  每 10 分钟 ping 一次 https://shift-scheduler-93l6.onrender.com/api/health
rem
rem  v8.11.2 起改用 --once 模式：每轮跑完就退出，
rem  避免常驻脚本被反复拉起导致进程堆积。
rem
rem  用法：右键本文件 ->「以管理员身份运行」（或直接双击）
rem  取消：schtasks /Delete /TN "ShiftSchedulerKeepAlive" /F
rem ===================================================================

setlocal
set TASKNAME=ShiftSchedulerKeepAlive
set SCRIPT=%~dp0keepalive.js
set NODE=node

where %NODE% >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set NODE=C:\Program Files\nodejs\node.exe
  ) else (
    echo [错误] 没有找到 node，请先安装 Node.js
    pause
    exit /b 1
  )
)

echo 正在注册计划任务 "%TASKNAME%" ...
echo   节点    : %NODE%
echo   脚本    : %SCRIPT%
echo.

schtasks /Create /TN "%TASKNAME%" /TR "\"%NODE%\" \"%SCRIPT%\" --once" /SC MINUTE /MO 10 /RL LIMITED /F

if errorlevel 1 (
  echo.
  echo [错误] 注册失败。可以试试以管理员身份运行。
) else (
  echo.
  echo [成功] 计划任务已注册，每 10 分钟自动保活一次（带重试）。
  echo   查看状态：schtasks /Query /TN "%TASKNAME%" /V /FO LIST
  echo   查看日志：type "%~dp0keepalive.log"
  echo   取消命令：schtasks /Delete /TN "%TASKNAME%" /F
)
pause
