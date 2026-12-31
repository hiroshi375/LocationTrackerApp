# 次回のAndroid通常更新でDEXの判定を確認する

製品版 1.0.6（53）の非圧縮DEXは12.4 MB、難読化率は90%。AGP 8.11.0とR8 8.11.18で生成した測定データはPlay Consoleの評価対象外で、最適化率とコード縮小率は「–」。Google Playは取得できる数値を評価する。

次回の通常更新では、プロジェクトと互換性のある修正済みのAGP・R8を使用する。内部テストに配布し、Play Consoleの対象App Bundleの詳細で最適化率・コード縮小率・難読化率を記録する。非圧縮DEXが基準の適用対象なら、各項目が25%以上であることを確認する。実機では既存履歴の保持、自動記録の開始・停止・保存、位置共有を再確認する。

[Google PlayのDEX判定仕様](https://developer.android.com/google/play/vitals/code-optimization)
