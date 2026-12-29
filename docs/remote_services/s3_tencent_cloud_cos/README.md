# Tencent Cloud COS

English | [中文](./README.zh-cn.md)

## Link

- international <https://console.tencentcloud.com/cos>

## 步骤 Steps

The example shows the steps of China version. International version should be similar.

1. Create a bucket with **private read-write permissions** and recommendly enable server-side-encryption.
2. In bucket list page, enter the bucket overview page of the bucket you just created. You should see the bucket name (your texts with the number of your account id), region, and access address.
   ![](./cos_bucket_info.png)
3. In CAM page, create api key, and note down the SecretID and SecretKey.
   ![](./cos_create_secret.png)
4. **Remove the bucket name from your access address to obtain your endpoint address! If your access address on the website is `https://<bucket-name-with-number>.cos.<region>.myqcloud.com`, then the endpoint address you are going to use is `https://cos.<region>.myqcloud.com`.**
5. In the Remotely Save settings, in the **S3 connection** section, set **Endpoint** to the endpoint address from step 4, **Region** to the region shown on the bucket overview page (step 2; it is filled in from the endpoint), and **Bucket name** to the full bucket name from step 2. Click **Add S3 key…** in the **S3 key** row, and set **Key ID** to the SecretID and **Secret access key** to the SecretKey from step 3. Keep the suggested **Name**, or enter your own (lowercase letters, digits and dashes). Click **Save**.
6. Click the **Check connectivity** icon (a plug) in the title row at the top of the settings tab, and **Save changes** next to it.
7. Sync!
