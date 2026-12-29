# 又拍云

## 链接

- 官网 <https://www.upyun.com/>
- 官网的 S3 文档 <https://help.upyun.com/knowledge-base/aws-s3%e5%85%bc%e5%ae%b9/>

## 注意！！！！！

又拍云似乎（？）文件都是默认公开的，强烈建议注意隐私问题，强烈建议设置插件加密。

## 步骤

1. 注册，新建对象存储。
2. 参考官网文档 <https://help.upyun.com/knowledge-base/aws-s3%e5%85%bc%e5%ae%b9/>，创建操作员然后创建 S3 访问凭证。
3. 在 Remotely Save 设置的“S3 connection”部分设置以下内容：
   - 服务地址（Endpoint）：`s3.api.upyun.com` **一定是这个域名**
   - 区域（Region）：`us-east-1`
   - 存储桶（Bucket）的名字：您创建的“服务名”
   - S3 key：点击“Add S3 key…”，在对话框中把访问凭证的 AccessKey 填入“Key ID”，把 SecretAccessKey 填入“Secret access key”。“Name”可以保留默认值，也可以自己填写（只能使用小写字母、数字和连字符）。点击“Save”。
4. 可以在插件设置的“Sync”部分，在“密码”（英文界面为“Encryption password”）一项中设置加密密码。
5. 点击设置页顶部的“Save changes”，保存设置。
6. 同步。
