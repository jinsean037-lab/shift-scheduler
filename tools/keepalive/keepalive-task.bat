@echo off
rem ===================================================================
rem  Render 保活 - Windows 计划任务注册脚本（需管理员权限运行）
rem  每 10 分钟 ping 一次 https://shift-scheduler-93l6.onrender.com/api/health
rem
rem  用法：右键本文件 ->「以管理员身份运行」
rem  取消：schtasks /Delete /TN "ShiftSchedulerKeepAlive" /F
rem ===================================================================

setlocal
set TASKNAME=ShiftSchedulerKeepAlive
set SCRIPT=%~dp0keepalive.js

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 没有找到 node，请先安装 Node.js
  pause
  exit /b 1
)

echo 正在注册计划任务 "%TASKNAME%" ...
schtasks /Create /TN "%TASKNAME%" /TR "\"C:\Program Files\nodejs\node.exe\" \"%SCRIPT%\"" /SC MINUTE /MO 10 /RL LIMITED /F

if errorlevel 1 (
  echo [错误] 注册失败，请以管理员身份运行
) else (
  echo.
  echo [成功] 计划任务已注册，每 10 分钟自动保活一次。
  echo 取消命令：schtasks /Delete /TN "%TASKNAME%" /F
)
pause
