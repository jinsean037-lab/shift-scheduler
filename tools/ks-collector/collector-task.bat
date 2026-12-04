@echo off
REM ============================================================
REM  课室占用采集器 · Windows 计划任务脚本
REM ============================================================
REM  用法：
REM    1. 先在同目录的 collector-task.bat 上右键「以管理员身份运行」
REM       （它会自动注册计划任务）
REM    2. 或者手动：任务计划程序 → 创建基本任务 → 触发器「计算机启动时」
REM       → 操作「启动程序」→ 程序 node.exe，参数：
REM          tools\ks-collector\collector.js
REM       → 「起始于」填仓库根目录
REM
REM  说明：
REM   - 采集器跑在**校园网内**的机器上，Render（在境外）访问不到教务系统（CERNET）
REM   - 采集器起一个 HTTP 服务，等线上服务器来调它现抓（不需要定时轮询）
REM   - 也可以加 --push 开启「主动推送」模式
REM ============================================================

setlocal

REM ---------- 改成你自己的配置 ----------
set "REPO=C:\Users\ASUS\shift-scheduler-v4"
set "KS_LISTEN_PORT=8787"
set "KS_LISTEN_HOST=0.0.0.0"
REM 采集器服务的鉴权 token（要和 Render 上的 KS_FETCH_TOKEN 一致）
set "KS_COLLECTOR_TOKEN=change-me-please"
REM 线上服务器地址
set "KS_TARGET=https://shift-scheduler-93l6.onrender.com"
REM ---------- 配置结束 ----------

echo.
echo === 课室占用采集器 ===
echo 仓库      : %REPO%
echo 监听      : %KS_LISTEN_HOST%:%KS_LISTEN_PORT%
echo 目标服务器 : %KS_TARGET%
echo.

REM 先测一下能不能抓到教务系统
echo [1/2] 测试教务系统连通性...
node "%REPO%\tools\ks-collector\collector.js" --once
if errorlevel 1 (
  echo.
  echo [!] 抓取失败。请确认这台机器现在在**校园网**内。
  echo.
  pause
  exit /b 1
)

echo.
echo [2/2] 启动采集器（常驻，等线上服务器来调）...
echo.
node "%REPO%\tools\ks-collector\collector.js"

pause
