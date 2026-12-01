using System;
using System.Buffers.Binary;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

// Each output token contributes to four independent sums. Different traversal
// orders compare equally, and repeated lines still contribute to the result.
public static class TokenFingerprint
{
    public static string FromFile(string path)
    {
        var utf8 = new UTF8Encoding(false, true);
        using var lines = new StreamReader(path, utf8, false, 65536);
        using var sha = SHA256.Create();
        var sums = new ulong[4];
        var buffer = new byte[256];
        var hash = new byte[32];
        string line;
        while ((line = lines.ReadLine()) != null)
        {
            int length = utf8.GetByteCount(line);
            if (buffer.Length < length) buffer = new byte[length];
            utf8.GetBytes(line, 0, line.Length, buffer, 0);
            if (!sha.TryComputeHash(buffer.AsSpan(0, length), hash, out _))
                throw new InvalidOperationException("Unable to hash token");
            for (int i = 0; i < sums.Length; i++)
                sums[i] = unchecked(sums[i] + BinaryPrimitives.ReadUInt64LittleEndian(hash.AsSpan(i * 8, 8)));
        }
        return String.Concat(Array.ConvertAll(sums, n => n.ToString("x16", CultureInfo.InvariantCulture)));
    }
}
