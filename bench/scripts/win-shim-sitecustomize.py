import os
if not hasattr(os, "O_NOFOLLOW"):
    os.O_NOFOLLOW = 0
