{{changes}}

## 下载

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| Windows（x64） | `Novelive-{{version}}-win-x64.exe` | NSIS 安装包 |
| macOS（Apple Silicon） | `Novelive-{{version}}-mac-arm64.dmg` | 磁盘映像（`.zip` 用于应用内更新元数据，一般下载 `.dmg` 即可） |
| Linux（x64） | `Novelive-{{version}}-linux-x86_64.AppImage` | 独立可执行文件 |

## 安装说明

当前各平台安装包均未进行代码签名。

- **Windows**：运行安装程序时若出现 SmartScreen 提示，点击「更多信息」，再选择「仍要运行」。
- **macOS**：仅支持 Apple Silicon 机型。由于应用未签名且未公证，首次打开可能被系统拦截，可前往「系统设置 → 隐私与安全性」点击「仍要打开」；若提示「已损坏，无法打开」，在终端执行以下命令后重新打开：

  ```bash
  xattr -dr com.apple.quarantine /Applications/Novelive.app
  ```

- **Linux**：赋予可执行权限后直接运行即可；部分发行版运行 AppImage 需要安装 `libfuse2`（或对应发行版的 FUSE 2 软件包）：

  ```bash
  chmod +x Novelive-{{version}}-linux-x86_64.AppImage
  ./Novelive-{{version}}-linux-x86_64.AppImage
  ```

## 更新

已安装的应用启动时会检查 GitHub Release 上的新版本；Windows 与 Linux 可在应用内下载并在确认后重启安装；macOS 会提示打开下载页手动更新。

## 校验

下载后可配合 `SHA256SUMS.txt` 校验文件完整性：

- **Linux**：

  ```bash
  sha256sum -c SHA256SUMS.txt --ignore-missing
  ```

- **macOS**：

  ```bash
  shasum -a 256 -c SHA256SUMS.txt --ignore-missing
  ```

- **Windows（PowerShell）**：运行以下命令并与 `SHA256SUMS.txt` 中对应行比对：

  ```powershell
  Get-FileHash .\Novelive-{{version}}-win-x64.exe -Algorithm SHA256
  ```

---

游玩别人分享的 `.novelive` 作品包不需要配置 API Key；创作需要在「设置 → 模型配置」添加模型供应商。
