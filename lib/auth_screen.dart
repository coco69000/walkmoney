import 'dart:io' show Platform;
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:firebase_auth/firebase_auth.dart' as fb_auth;
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:google_sign_in/google_sign_in.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:purchases_flutter/purchases_flutter.dart';
import 'package:url_launcher/url_launcher.dart';
import 'constants.dart';
import 'main.dart' show MainScreenController, resetAppControllers;
import 'l10n/l10n_helper.dart';
import 'ip_geo_service.dart';

class AuthController extends GetxController {
  final RxBool isLoadingOnboarding = true.obs;
  final RxBool hasSeenOnboarding = false.obs;
  final RxInt currentPage = 0.obs;

  final RxBool isLoadingAuth = false.obs;
  final RxBool isLoadingGoogle = false.obs;
  final RxBool isRegistering = false.obs;
  final RxBool isLogin = true.obs;
  final RxBool acceptTerms = false.obs;
  final RxBool obscurePassword = true.obs;

  final TextEditingController usernameController = TextEditingController();
  final TextEditingController emailController = TextEditingController();
  final TextEditingController passwordController = TextEditingController();
  PageController? _pageController;
  PageController get pageController => _pageController ??= PageController();

  List<Map<String, String>> getSlides(BuildContext context) {
    final l10n = context.tr;
    final String gpsTitle = 'onboardingTitleGps'.tr;
    final String gpsDesc = 'onboardingDescGps'.tr;

    return [
      {
        "title": l10n.onboardingTitle1,
        "description": l10n.onboardingDesc1,
        "icon": "directions_walk"
      },
      {"title": gpsTitle, "description": gpsDesc, "icon": "navigation"},
      {
        "title": l10n.onboardingTitle2,
        "description": l10n.onboardingDesc2,
        "icon": "receipt_long"
      },
      {
        "title": l10n.onboardingTitle3,
        "description": l10n.onboardingDesc3,
        "icon": "eco"
      },
    ];
  }

  @override
  void onInit() {
    super.onInit();
    checkOnboarding();
  }

  @override
  void onClose() {
    usernameController.dispose();
    emailController.dispose();
    passwordController.dispose();
    _pageController?.dispose();
    _pageController = null;
    super.onClose();
  }

  Future<void> checkOnboarding() async {
    try {
      final prefs = await SharedPreferences.getInstance();

      // 1. Gérer l'Onboarding
      hasSeenOnboarding.value = prefs.getBool('has_seen_onboarding') ?? false;

      // 2. Gérer la langue via IP avec un timeout strict pour ne JAMAIS bloquer
      String? savedLang = prefs.getString('app_language');
      if (savedLang != null) {
        Get.updateLocale(Locale(savedLang));
      } else {
        try {
          final data = await IpGeoService.getGeoData()
              .timeout(const Duration(seconds: 2));
          if (data != null) {
            String countryCode =
                (data['country_code'] ?? data['countryCode'] ?? 'FR')
                    .toString()
                    .toUpperCase();
            String detectedLang = IpGeoService.resolveLanguage(countryCode);
            Get.updateLocale(Locale(detectedLang));
            prefs.setString('app_language', detectedLang);
          }
        } catch (e) {
          debugPrint("⚠️ Timeout ou erreur IpGeoService (fallback 'fr') : $e");
          Get.updateLocale(const Locale('fr'));
        }
      }
    } catch (e) {
      debugPrint("⚠️ Erreur SharedPreferences dans checkOnboarding : $e");
    } finally {
      // Quoi qu'il arrive, on arrête le loader !
      isLoadingOnboarding.value = false;
    }
  }

  Future<void> completeOnboarding() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setBool('has_seen_onboarding', true);
    } catch (e) {
      debugPrint(
          "⚠️ Impossible d'écrire has_seen_onboarding dans SharedPreferences : $e");
    } finally {
      // Déclenche le passage à l'écran suivant QUOI QU'IL ARRIVE
      hasSeenOnboarding.value = true;
    }
  }

  void toggleAuthMode() {
    isLogin.value = !isLogin.value;
  }

  Future<void> submitAuth(BuildContext context) async {
    if (isLoadingAuth.value) return;
    final l10n = context.tr;
    final email = emailController.text.trim();
    final password = passwordController.text.trim();
    final username = usernameController.text.trim();

    if (!isLogin.value && username.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.enterUsername)),
      );
      return;
    }

    if (!isLogin.value && !acceptTerms.value) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(l10n.mustAcceptTerms),
          backgroundColor: Colors.red,
        ),
      );
      return;
    }

    if (email.isEmpty || password.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.fillEmailAndPassword)),
      );
      return;
    }

    final emailRegex = RegExp(
        r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$");
    if (!emailRegex.hasMatch(email)) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('invalidEmailFormat'.tr),
          backgroundColor: Colors.red,
        ),
      );
      return;
    }

    // Validation du pseudo à l'inscription (3 à 20 caractères, alphanumérique et underscores)
    if (!isLogin.value) {
      if (username.length < 3 || username.length > 20) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('usernameLengthError'.tr),
            backgroundColor: Colors.red,
          ),
        );
        return;
      }
      final usernameRegex = RegExp(r'^[a-zA-Z0-9_]+$');
      if (!usernameRegex.hasMatch(username)) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('usernameCharsError'.tr),
            backgroundColor: Colors.red,
          ),
        );
        return;
      }
    }

    // Validation mot de passe (8+ caractères avec lettres et chiffres à l'inscription)
    if (!isLogin.value) {
      final bool hasMinLength = password.length >= 8;
      final bool hasLetter = RegExp(r'[A-Za-z]').hasMatch(password);
      final bool hasDigit = RegExp(r'[0-9]').hasMatch(password);
      if (!hasMinLength || !hasLetter || !hasDigit) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('passwordMinLength'.tr),
            backgroundColor: Colors.orange,
          ),
        );
        return;
      }
    } else {
      if (password.length < 6) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.passwordMinLength)),
        );
        return;
      }
    }

    isLoadingAuth.value = true;

    try {
      if (isLogin.value) {
        // CONNEXION
        final userCred =
            await fb_auth.FirebaseAuth.instance.signInWithEmailAndPassword(
          email: email,
          password: password,
        );
        if (userCred.user != null) {
          try {
            if (await Purchases.isConfigured) {
              await Purchases.logIn(userCred.user!.uid);
            }
          } catch (e) {
            debugPrint("Erreur RevenueCat logIn : $e");
          }
          emailController.clear();
          passwordController.clear();
          usernameController.clear();
        }
      } else {
        // INSCRIPTION : 0. Vérification préalable de disponibilité du pseudo
        final checkCallable =
            FirebaseFunctions.instance.httpsCallable('checkUsernameAvailable');
        final checkRes = await checkCallable.call({'username': username});
        if (checkRes.data?['available'] != true) {
          if (context.mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text('usernameUnavailable'.tr),
                backgroundColor: Colors.red,
              ),
            );
          }
          isLoadingAuth.value = false;
          return;
        }

        isRegistering.value = true;
        fb_auth.UserCredential userCred =
            await fb_auth.FirebaseAuth.instance.createUserWithEmailAndPassword(
          email: email,
          password: password,
        );

        final user = userCred.user;
        if (user == null) {
          throw fb_auth.FirebaseAuthException(
            code: 'user-not-found',
            message: 'cannotCreateAccount'.tr,
          );
        }
        final uid = user.uid;

        // Détection préalable du pays (timeout court 2s) pour initialiser public_profiles.country dès la création
        String initialCountry = 'Monde';
        try {
          initialCountry = await IpGeoService.getCountryName()
              .timeout(const Duration(seconds: 2));
        } catch (_) {}

        // 1. Réservation atomique du pseudo ET initialisation complète du profil côté serveur
        // (évite toute erreur permission-denied sur les champs protégés par les règles Firestore)
        try {
          final callable =
              FirebaseFunctions.instance.httpsCallable('claimInitialUsername');
          await callable.call({
            'username': username,
            'country': initialCountry,
          });
        } catch (claimErr) {
          // Nettoyer le compte Auth nouvellement créé si le pseudo vient d'être pris
          try {
            await user.delete();
          } catch (_) {
            // Repli : déconnecter l'utilisateur pour éviter un compte fantôme non initialisé
            try {
              await fb_auth.FirebaseAuth.instance.signOut();
            } catch (_) {}
          }
          rethrow;
        }

        // 2. Mise à jour du DisplayName
        try {
          await user.updateDisplayName(username);
        } catch (_) {}

        try {
          if (await Purchases.isConfigured) {
            await Purchases.logIn(uid);
          }
        } catch (e) {
          debugPrint("Erreur RevenueCat logIn : $e");
        }

        // 3. Fallback en tâche de fond via Cloud Function sécurisée si le pays était 'Monde'
        if (initialCountry == 'Monde') {
          IpGeoService.getCountryName().then((detectedCountry) async {
            if (detectedCountry != 'Monde') {
              try {
                await FirebaseFunctions.instance
                    .httpsCallable('updatePublicProfile')
                    .call({'country': detectedCountry});
              } catch (e) {
                debugPrint(
                    "Erreur sauvegarde pays via updatePublicProfile : $e");
              }
            }
          }).catchError((_) {});
        }

        try {
          await FirebaseFunctions.instance
              .httpsCallable('sendVerificationEmailBrevo')
              .call();
        } catch (_) {}

        emailController.clear();
        passwordController.clear();
        usernameController.clear();

        // Affichage notification sécurisé sans context potentiellement démonté
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (Get.overlayContext != null) {
            Get.snackbar(
              'accountCreated'.tr,
              'accountCreatedCheckEmail'.tr,
              backgroundColor: Colors.green,
              colorText: Colors.white,
              duration: const Duration(seconds: 4),
            );
          }
        });
      }
    } on fb_auth.FirebaseAuthException catch (e) {
      final l10n = currentL10n;
      String errorMessage = l10n.authError;
      if (e.code == 'weak-password') {
        errorMessage = l10n.weakPassword;
      } else if (e.code == 'email-already-in-use') {
        errorMessage = l10n.emailAlreadyInUse;
      } else if (e.code == 'user-not-found' ||
          e.code == 'wrong-password' ||
          e.code == 'invalid-credential') {
        errorMessage = l10n.wrongCredentials;
      } else if (e.code == 'invalid-email') {
        errorMessage = l10n.invalidEmail;
      } else {
        errorMessage = e.message ?? errorMessage;
      }
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (Get.overlayContext != null) {
          Get.snackbar(l10n.error, errorMessage,
              backgroundColor: Colors.red, colorText: Colors.white);
        }
      });
    } on FirebaseFunctionsException catch (e) {
      final l10n = currentL10n;
      final errorMessage = (e.message != null && e.message!.trim().isNotEmpty)
          ? e.message!
          : l10n.authError;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (Get.overlayContext != null) {
          Get.snackbar(l10n.error, errorMessage,
              backgroundColor: Colors.red, colorText: Colors.white);
        }
      });
    } catch (e) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (Get.overlayContext != null) {
          Get.snackbar(currentL10n.error, '$e',
              backgroundColor: Colors.red, colorText: Colors.white);
        }
      });
    } finally {
      isRegistering.value = false;
      isLoadingAuth.value = false;
    }
  }

  Future<void> signInWithGoogle(BuildContext context) async {
    if (isLoadingAuth.value || isLoadingGoogle.value) return;
    isLoadingGoogle.value = true;

    try {
      final GoogleSignIn googleSignIn =
          GoogleSignIn(scopes: ['email', 'profile']);
      final GoogleSignInAccount? googleUser = await googleSignIn.signIn();

      if (googleUser == null) {
        // L'utilisateur a annulé la sélection de compte Google
        return;
      }

      final GoogleSignInAuthentication googleAuth =
          await googleUser.authentication;
      final fb_auth.OAuthCredential credential =
          fb_auth.GoogleAuthProvider.credential(
        accessToken: googleAuth.accessToken,
        idToken: googleAuth.idToken,
      );

      final fb_auth.UserCredential userCred =
          await fb_auth.FirebaseAuth.instance.signInWithCredential(credential);
      final fb_auth.User? user = userCred.user;
      if (user == null) {
        throw fb_auth.FirebaseAuthException(
          code: 'user-not-found',
          message: 'cannotCreateAccount'.tr,
        );
      }

      // Vérifier si le profil Firestore existe déjà (première connexion Google)
      final userDoc = await FirebaseFirestore.instance
          .collection('users')
          .doc(user.uid)
          .get();

      if (!userDoc.exists) {
        isRegistering.value = true;

        // Construire un pseudo valide (3-20 chars alphanumériques + underscore)
        String rawBase =
            (user.displayName ?? user.email?.split('@').first ?? 'Walker')
                .replaceAll(RegExp(r'[^a-zA-Z0-9_]'), '');
        if (rawBase.length < 3) {
          rawBase = 'Walker${user.uid.substring(0, 4)}';
        }
        if (rawBase.length > 15) {
          rawBase = rawBase.substring(0, 15);
        }

        String chosenUsername = rawBase;
        final checkCallable =
            FirebaseFunctions.instance.httpsCallable('checkUsernameAvailable');
        try {
          final checkRes =
              await checkCallable.call({'username': chosenUsername});
          if (checkRes.data?['available'] != true) {
            final suffix = (DateTime.now().millisecondsSinceEpoch % 9000 + 1000)
                .toString();
            chosenUsername =
                '${rawBase.substring(0, rawBase.length > 15 ? 15 : rawBase.length)}_$suffix';
          }
        } catch (_) {
          final suffix =
              (DateTime.now().millisecondsSinceEpoch % 9000 + 1000).toString();
          chosenUsername =
              '${rawBase.substring(0, rawBase.length > 15 ? 15 : rawBase.length)}_$suffix';
        }

        String initialCountry = 'Monde';
        try {
          initialCountry = await IpGeoService.getCountryName()
              .timeout(const Duration(seconds: 2));
        } catch (_) {}

        await FirebaseFunctions.instance
            .httpsCallable('claimInitialUsername')
            .call({
          'username': chosenUsername,
          'country': initialCountry,
        });

        try {
          await user.updateDisplayName(chosenUsername);
        } catch (_) {}
      }

      try {
        if (await Purchases.isConfigured) {
          await Purchases.logIn(user.uid);
        }
      } catch (e) {
        debugPrint("Erreur RevenueCat logIn (Google): $e");
      }

      emailController.clear();
      passwordController.clear();
      usernameController.clear();
    } on fb_auth.FirebaseAuthException catch (e) {
      final l10n = currentL10n;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (Get.overlayContext != null) {
          Get.snackbar(
            l10n.error,
            e.message ?? l10n.authError,
            backgroundColor: Colors.red,
            colorText: Colors.white,
          );
        }
      });
    } catch (e) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (Get.overlayContext != null) {
          Get.snackbar(
            currentL10n.error,
            'Connexion Google échouée. Vérifiez la configuration Firebase (SHA-1 / Google Auth).',
            backgroundColor: Colors.red,
            colorText: Colors.white,
            duration: const Duration(seconds: 5),
          );
        }
      });
      debugPrint('Erreur Google Sign-In : $e');
    } finally {
      isRegistering.value = false;
      isLoadingGoogle.value = false;
    }
  }

  Future<void> signInWithApple(BuildContext context) async {
    if (isLoadingAuth.value || isLoadingGoogle.value) return;
    isLoadingGoogle.value = true;
    try {
      final appleProvider = fb_auth.AppleAuthProvider()
        ..addScope('email')
        ..addScope('name');
      final userCred = await fb_auth.FirebaseAuth.instance
          .signInWithProvider(appleProvider);
      final user = userCred.user;
      if (user == null) return;
      final userDocRef =
          FirebaseFirestore.instance.collection('users').doc(user.uid);
      final userDoc = await userDocRef.get();
      if (!userDoc.exists) {
        final displayName = (user.displayName ?? '').trim();
        await userDocRef.set({
          'uid': user.uid,
          'email': user.email ?? '',
          'name': displayName.isNotEmpty ? displayName : 'WalkMoney',
          'points': 0,
          'lames': 0,
          'createdAt': FieldValue.serverTimestamp(),
        }, SetOptions(merge: true));
      }
      try {
        await Purchases.logIn(user.uid);
      } catch (e) {
        debugPrint("Erreur RevenueCat logIn (Apple): $e");
      }
      Get.offAllNamed('/main');
    } catch (e) {
      debugPrint('Erreur Apple Sign-In : $e');
      if (Get.overlayContext != null) {
        Get.snackbar(
          currentL10n.error,
          'Connexion Apple échouée : $e',
          backgroundColor: Colors.red,
          colorText: Colors.white,
          duration: const Duration(seconds: 5),
        );
      }
    } finally {
      isRegistering.value = false;
      isLoadingGoogle.value = false;
    }
  }

  Future<bool> sendPasswordReset(String email) async {
    final l10n = currentL10n;
    final trimmedEmail = email.trim();
    if (trimmedEmail.isEmpty) {
      if (Get.overlayContext != null) {
        Get.snackbar(
          l10n.emailRequired,
          l10n.enterEmailForReset,
          backgroundColor: Colors.orange,
          colorText: Colors.white,
        );
      }
      return false;
    }

    final emailRegex = RegExp(
        r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$");
    if (!emailRegex.hasMatch(trimmedEmail)) {
      if (Get.overlayContext != null) {
        Get.snackbar(
          l10n.error,
          l10n.invalidEmail,
          backgroundColor: Colors.red,
          colorText: Colors.white,
        );
      }
      return false;
    }

    try {
      await FirebaseFunctions.instance
          .httpsCallable('sendPasswordResetEmailBrevo')
          .call({'email': trimmedEmail});
      if (Get.overlayContext != null) {
        Get.snackbar(
          l10n.emailSent,
          "${'resetEmailSentDetail'.tr} ($trimmedEmail)",
          backgroundColor: Colors.green,
          colorText: Colors.white,
          duration: const Duration(seconds: 5),
        );
      }
      return true;
    } on FirebaseFunctionsException catch (e) {
      if (Get.overlayContext != null) {
        Get.snackbar(
          l10n.error,
          e.message ?? l10n.invalidEmail,
          backgroundColor: Colors.red,
          colorText: Colors.white,
        );
      }
      return false;
    } on fb_auth.FirebaseAuthException catch (e) {
      if (e.code == 'user-not-found') {
        // Protection anti-énumération de comptes
        if (Get.overlayContext != null) {
          Get.snackbar(
            l10n.emailSent,
            "${'resetEmailSentDetail'.tr} ($trimmedEmail)",
            backgroundColor: Colors.green,
            colorText: Colors.white,
            duration: const Duration(seconds: 5),
          );
        }
        return true;
      }
      String msg = l10n.authError;
      if (e.code == 'invalid-email') {
        msg = l10n.invalidEmail;
      } else {
        msg = e.message ?? msg;
      }
      if (Get.overlayContext != null) {
        Get.snackbar(l10n.error, msg,
            backgroundColor: Colors.red, colorText: Colors.white);
      }
      return false;
    } catch (e) {
      if (Get.overlayContext != null) {
        Get.snackbar(l10n.error, '$e',
            backgroundColor: Colors.red, colorText: Colors.white);
      }
      return false;
    }
  }
}

class OnboardingGuard extends StatefulWidget {
  const OnboardingGuard({super.key});

  @override
  State<OnboardingGuard> createState() => _OnboardingGuardState();
}

class _OnboardingGuardState extends State<OnboardingGuard> {
  late final Stream<fb_auth.User?> _authStateStream;
  bool _hasResetControllers = false;

  @override
  void initState() {
    super.initState();
    _authStateStream = fb_auth.FirebaseAuth.instance.authStateChanges();
  }

  @override
  Widget build(BuildContext context) {
    final authController = Get.isRegistered<AuthController>()
        ? Get.find<AuthController>()
        : Get.put(AuthController());

    return Obx(() {
      final bool isRegistering = authController.isRegistering.value;
      if (authController.isLoadingOnboarding.value) {
        return const Scaffold(
          body: Center(child: CircularProgressIndicator(color: primaryGreen)),
        );
      }

      if (!authController.hasSeenOnboarding.value) {
        return OnboardingScreen(
            onFinish: () => authController.completeOnboarding());
      }

      return StreamBuilder<fb_auth.User?>(
        stream: _authStateStream,
        builder: (context, snapshot) {
          if (snapshot.connectionState == ConnectionState.waiting ||
              isRegistering) {
            return const Scaffold(
              body:
                  Center(child: CircularProgressIndicator(color: primaryGreen)),
            );
          }
          if (snapshot.hasData && snapshot.data != null) {
            _hasResetControllers = false;
            return MainScreenController();
          }
          // L'utilisateur est déconnecté : réinitialise les contrôleurs une seule fois par déconnexion
          if (!_hasResetControllers) {
            _hasResetControllers = true;
            WidgetsBinding.instance.addPostFrameCallback((_) {
              resetAppControllers();
            });
          }
          return const AuthScreen();
        },
      );
    });
  }
}

class OnboardingScreen extends StatelessWidget {
  final VoidCallback onFinish;

  const OnboardingScreen({super.key, required this.onFinish});

  IconData _getIconData(String iconName) {
    switch (iconName) {
      case 'directions_walk':
        return Icons.directions_walk;
      case 'navigation':
        return Icons.navigation_rounded;
      case 'receipt_long':
        return Icons.receipt_long;
      case 'emoji_events':
        return Icons.emoji_events;
      case 'eco':
        return Icons.eco;
      default:
        return Icons.star;
    }
  }

  @override
  Widget build(BuildContext context) {
    final authController = Get.isRegistered<AuthController>()
        ? Get.find<AuthController>()
        : Get.put(AuthController());
    final l10n = context.tr;
    final slides = authController.getSlides(context);

    return Scaffold(
      backgroundColor: Colors.white,
      body: SafeArea(
        child: Column(
          children: [
            Align(
              alignment: Alignment.topRight,
              child: Padding(
                padding: const EdgeInsets.only(top: 8.0, right: 16.0),
                child: TextButton(
                  onPressed: onFinish,
                  child: Text(
                    'skip'.tr,
                    style: const TextStyle(
                      color: primaryGreen,
                      fontWeight: FontWeight.bold,
                      fontSize: 15,
                    ),
                  ),
                ),
              ),
            ),
            Expanded(
              child: PageView.builder(
                controller: authController.pageController,
                onPageChanged: (index) {
                  authController.currentPage.value = index;
                },
                itemCount: slides.length,
                itemBuilder: (context, index) {
                  final slide = slides[index];
                  return Padding(
                    padding: const EdgeInsets.all(40.0),
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Container(
                          padding: const EdgeInsets.all(30),
                          decoration: BoxDecoration(
                            color: primaryGreen.withValues(alpha: 0.1),
                            shape: BoxShape.circle,
                          ),
                          child: Icon(
                            _getIconData(slide["icon"]!),
                            size: 100,
                            color: primaryGreen,
                          ),
                        ),
                        const SizedBox(height: 40),
                        Text(
                          slide["title"]!,
                          style: const TextStyle(
                            fontSize: 24,
                            fontWeight: FontWeight.bold,
                            color: textDark,
                          ),
                          textAlign: TextAlign.center,
                        ),
                        const SizedBox(height: 20),
                        Text(
                          slide["description"]!,
                          style: const TextStyle(
                            fontSize: 16,
                            color: Colors.grey,
                            height: 1.5,
                          ),
                          textAlign: TextAlign.center,
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 20),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Obx(() => Row(
                        children: List.generate(
                          slides.length,
                          (index) => Container(
                            margin: const EdgeInsets.only(right: 5),
                            height: 10,
                            width: authController.currentPage.value == index
                                ? 25
                                : 10,
                            decoration: BoxDecoration(
                              color: authController.currentPage.value == index
                                  ? primaryGreen
                                  : Colors.grey[300],
                              borderRadius: BorderRadius.circular(5),
                            ),
                          ),
                        ),
                      )),
                  Obx(() => ElevatedButton(
                        onPressed: () {
                          if (authController.currentPage.value ==
                              slides.length - 1) {
                            onFinish();
                          } else {
                            authController.pageController.nextPage(
                              duration: const Duration(milliseconds: 300),
                              curve: Curves.easeIn,
                            );
                          }
                        },
                        style: ElevatedButton.styleFrom(
                          backgroundColor: primaryGreen,
                          foregroundColor: Colors.white,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(20),
                          ),
                          padding: const EdgeInsets.symmetric(
                              horizontal: 30, vertical: 12),
                        ),
                        child: Text(
                          authController.currentPage.value == slides.length - 1
                              ? l10n.getStarted
                              : l10n.next,
                          style: const TextStyle(fontWeight: FontWeight.bold),
                        ),
                      )),
                ],
              ),
            )
          ],
        ),
      ),
    );
  }
}

class AuthScreen extends StatelessWidget {
  const AuthScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final authController = Get.find<AuthController>();
    final l10n = context.tr;

    return Scaffold(
      resizeToAvoidBottomInset: true,
      body: Container(
        width: double.infinity,
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [primaryGreen, Colors.green[900]!],
          ),
        ),
        child: SafeArea(
          child: Column(
            children: [
              const SizedBox(height: 20),
              const Icon(Icons.eco, size: 60, color: Colors.white),
              const SizedBox(height: 10),
              const Text(
                "WalkMoney",
                style: TextStyle(
                  fontSize: 32,
                  fontWeight: FontWeight.bold,
                  color: Colors.white,
                  letterSpacing: 2,
                ),
              ),
              const SizedBox(height: 20),
              Expanded(
                child: Container(
                  width: double.infinity,
                  decoration: const BoxDecoration(
                    color: Colors.white,
                    borderRadius:
                        BorderRadius.vertical(top: Radius.circular(40)),
                  ),
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.all(30),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Obx(() => Text(
                              authController.isLogin.value
                                  ? l10n.welcomeBack
                                  : l10n.createAccount,
                              style: const TextStyle(
                                fontSize: 24,
                                fontWeight: FontWeight.bold,
                                color: textDark,
                              ),
                              textAlign: TextAlign.center,
                            )),
                        const SizedBox(height: 30),

                        // CHAMP PSEUDO (Seulement pour l'inscription)
                        Obx(() {
                          if (authController.isLogin.value) {
                            return const SizedBox.shrink();
                          }
                          return Column(
                            children: [
                              TextField(
                                controller: authController.usernameController,
                                autofillHints: const [AutofillHints.username],
                                decoration: InputDecoration(
                                  labelText: l10n.username,
                                  prefixIcon: const Icon(Icons.person,
                                      color: primaryGreen),
                                  border: OutlineInputBorder(
                                    borderRadius: BorderRadius.circular(15),
                                    borderSide: BorderSide.none,
                                  ),
                                  filled: true,
                                  fillColor: Colors.grey[100],
                                ),
                              ),
                              const SizedBox(height: 15),
                            ],
                          );
                        }),

                        // CHAMP EMAIL
                        TextField(
                          controller: authController.emailController,
                          keyboardType: TextInputType.emailAddress,
                          autofillHints: const [AutofillHints.email],
                          decoration: InputDecoration(
                            labelText: l10n.email,
                            prefixIcon:
                                const Icon(Icons.email, color: primaryGreen),
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(15),
                              borderSide: BorderSide.none,
                            ),
                            filled: true,
                            fillColor: Colors.grey[100],
                          ),
                        ),
                        const SizedBox(height: 15),

                        // CHAMP MOT DE PASSE
                        Obx(() => TextField(
                              controller: authController.passwordController,
                              obscureText: authController.obscurePassword.value,
                              enableSuggestions: false,
                              autocorrect: false,
                              autofillHints: const [AutofillHints.password],
                              decoration: InputDecoration(
                                labelText: l10n.password,
                                prefixIcon: const Icon(Icons.lock_outline,
                                    color: primaryGreen),
                                suffixIcon: IconButton(
                                  icon: Icon(
                                    authController.obscurePassword.value
                                        ? Icons.visibility_off_outlined
                                        : Icons.visibility_outlined,
                                    color: Colors.grey[600],
                                  ),
                                  onPressed: () =>
                                      authController.obscurePassword.toggle(),
                                ),
                                border: OutlineInputBorder(
                                  borderRadius: BorderRadius.circular(15),
                                  borderSide: BorderSide.none,
                                ),
                                filled: true,
                                fillColor: Colors.grey[100],
                              ),
                            )),
                        // LIEN MOT DE PASSE OUBLIÉ (affiché uniquement en mode connexion)
                        Obx(() {
                          if (!authController.isLogin.value) {
                            return const SizedBox.shrink();
                          }
                          return Align(
                            alignment: Alignment.centerRight,
                            child: TextButton(
                              onPressed: () {
                                showDialog(
                                  context: context,
                                  builder: (ctx) => _ForgotPasswordDialog(
                                    initialEmail: authController
                                        .emailController.text
                                        .trim(),
                                    onSendReset: (email) =>
                                        authController.sendPasswordReset(email),
                                  ),
                                );
                              },
                              child: Text(
                                l10n.forgotPassword,
                                style: const TextStyle(
                                  color: primaryGreen,
                                  fontWeight: FontWeight.w600,
                                  fontSize: 13,
                                ),
                              ),
                            ),
                          );
                        }),
                        // CHAMP CONDITIONS LÉGALES (Uniquement affiché lors de l'inscription)
                        Obx(() {
                          if (authController.isLogin.value) {
                            return const SizedBox.shrink();
                          }
                          return Padding(
                            padding: const EdgeInsets.only(bottom: 15.0),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.center,
                              children: [
                                Checkbox(
                                  value: authController.acceptTerms.value,
                                  activeColor: primaryGreen,
                                  onChanged: (val) => authController
                                      .acceptTerms.value = val ?? false,
                                ),
                                Expanded(
                                  child: Wrap(
                                    children: [
                                      Text(l10n.acceptTermsPrefix,
                                          style: const TextStyle(
                                              fontSize: 12, color: textDark)),
                                      GestureDetector(
                                        onTap: () async {
                                          try {
                                            await launchUrl(
                                              Uri.parse(
                                                  'https://walkmoney-1cdad.web.app/cgu'),
                                              mode: LaunchMode
                                                  .externalApplication,
                                            );
                                          } catch (_) {}
                                        },
                                        child: Text(
                                          l10n.cguAndEula,
                                          style: const TextStyle(
                                              fontSize: 12,
                                              color: primaryGreen,
                                              fontWeight: FontWeight.bold,
                                              decoration:
                                                  TextDecoration.underline),
                                        ),
                                      ),
                                      Text(l10n.andThe,
                                          style: const TextStyle(
                                              fontSize: 12, color: textDark)),
                                      GestureDetector(
                                        onTap: () async {
                                          try {
                                            await launchUrl(
                                              Uri.parse(
                                                  'https://walkmoney-1cdad.web.app/privacy'),
                                              mode: LaunchMode
                                                  .externalApplication,
                                            );
                                          } catch (_) {}
                                        },
                                        child: Text(
                                          l10n.privacyPolicy,
                                          style: const TextStyle(
                                              fontSize: 12,
                                              color: primaryGreen,
                                              fontWeight: FontWeight.bold,
                                              decoration:
                                                  TextDecoration.underline),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          );
                        }),

                        // BOUTON DE VALIDATION
                        Obx(() {
                          if (authController.isLoadingAuth.value) {
                            return const Center(
                                child: Padding(
                              padding: EdgeInsets.symmetric(vertical: 10),
                              child: CircularProgressIndicator(
                                  color: primaryGreen),
                            ));
                          }
                          return ElevatedButton(
                            onPressed: () => authController.submitAuth(context),
                            style: ElevatedButton.styleFrom(
                              backgroundColor: primaryGreen,
                              foregroundColor: Colors.white,
                              padding: const EdgeInsets.symmetric(vertical: 15),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(15),
                              ),
                              elevation: 2,
                            ),
                            child: Text(
                              authController.isLogin.value
                                  ? l10n.login
                                  : l10n.signup,
                              style: const TextStyle(
                                  fontSize: 16, fontWeight: FontWeight.bold),
                            ),
                          );
                        }),
                        const SizedBox(height: 18),

                        // SÉPARATEUR "OU"
                        Row(
                          children: [
                            Expanded(
                                child: Divider(
                                    color: Colors.grey[300], thickness: 1)),
                            Padding(
                              padding:
                                  const EdgeInsets.symmetric(horizontal: 12),
                              child: Text(
                                'OU',
                                style: TextStyle(
                                  color: Colors.grey[600],
                                  fontWeight: FontWeight.w600,
                                  fontSize: 12,
                                ),
                              ),
                            ),
                            Expanded(
                                child: Divider(
                                    color: Colors.grey[300], thickness: 1)),
                          ],
                        ),
                        const SizedBox(height: 18),

                        // BOUTON GOOGLE SIGN-IN (Connexion & Inscription)
                        Obx(() {
                          final busy = authController.isLoadingGoogle.value ||
                              authController.isLoadingAuth.value;
                          return OutlinedButton(
                            onPressed: busy
                                ? null
                                : () =>
                                    authController.signInWithGoogle(context),
                            style: OutlinedButton.styleFrom(
                              backgroundColor: Colors.white,
                              foregroundColor: textDark,
                              side: BorderSide(
                                  color: Colors.grey.shade300, width: 1.2),
                              padding: const EdgeInsets.symmetric(vertical: 13),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(15),
                              ),
                              elevation: 0,
                            ),
                            child: authController.isLoadingGoogle.value
                                ? const SizedBox(
                                    height: 20,
                                    width: 20,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                      color: primaryGreen,
                                    ),
                                  )
                                : Row(
                                    mainAxisAlignment: MainAxisAlignment.center,
                                    children: [
                                      const _GoogleGLogo(size: 20),
                                      const SizedBox(width: 12),
                                      Text(
                                        authController.isLogin.value
                                            ? 'Continuer avec Google'
                                            : "S'inscrire avec Google",
                                        style: const TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w600,
                                          color: textDark,
                                        ),
                                      ),
                                    ],
                                  ),
                          );
                        }),
                        if (!kIsWeb && Platform.isIOS) ...[
                          const SizedBox(height: 10),
                          Obx(() {
                            final busy = authController.isLoadingGoogle.value ||
                                authController.isLoadingAuth.value;
                            return ElevatedButton.icon(
                              onPressed: busy
                                  ? null
                                  : () => authController.signInWithApple(context),
                              style: ElevatedButton.styleFrom(
                                backgroundColor: Colors.black,
                                foregroundColor: Colors.white,
                                minimumSize: const Size(double.infinity, 52),
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(14),
                                ),
                              ),
                              icon: const Icon(Icons.apple, size: 22),
                              label: Text(
                                authController.isLogin.value
                                    ? 'Continuer avec Apple'
                                    : "S'inscrire avec Apple",
                                style: const TextStyle(
                                  fontSize: 15,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            );
                          }),
                        ],
                        const SizedBox(height: 12),

                        // BOUTON BASCULE LOGIN / SIGNUP
                        Obx(() => TextButton(
                              onPressed: () => authController.toggleAuthMode(),
                              child: Text(
                                authController.isLogin.value
                                    ? l10n.noAccountYet
                                    : l10n.alreadyHaveAccount,
                                style: const TextStyle(
                                  color: primaryGreen,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            )),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ForgotPasswordDialog extends StatefulWidget {
  final String initialEmail;
  final Future<bool> Function(String email) onSendReset;

  const _ForgotPasswordDialog({
    required this.initialEmail,
    required this.onSendReset,
  });

  @override
  State<_ForgotPasswordDialog> createState() => _ForgotPasswordDialogState();
}

class _ForgotPasswordDialogState extends State<_ForgotPasswordDialog> {
  late final TextEditingController _emailController;
  String? _errorText;
  bool _isSending = false;

  @override
  void initState() {
    super.initState();
    _emailController = TextEditingController(text: widget.initialEmail);
  }

  @override
  void dispose() {
    _emailController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final l10n = context.tr;
    final email = _emailController.text.trim();
    if (email.isEmpty) {
      setState(() => _errorText = l10n.enterEmailForReset);
      return;
    }
    final emailRegex = RegExp(
        r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$");
    if (!emailRegex.hasMatch(email)) {
      setState(() => _errorText = l10n.invalidEmail);
      return;
    }

    setState(() {
      _errorText = null;
      _isSending = true;
    });

    final sent = await widget.onSendReset(email);
    if (!mounted) return;
    if (sent) {
      Navigator.of(context).pop();
    } else {
      setState(() => _isSending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.tr;
    return AlertDialog(
      title: Text('forgotPassword'.tr),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'enterEmailForResetInstructions'.tr,
            style: const TextStyle(fontSize: 14),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _emailController,
            enabled: !_isSending,
            keyboardType: TextInputType.emailAddress,
            autofillHints: const [AutofillHints.email],
            onChanged: (_) {
              if (_errorText != null) setState(() => _errorText = null);
            },
            onSubmitted: (_) => _isSending ? null : _submit(),
            decoration: InputDecoration(
              labelText: l10n.email,
              errorText: _errorText,
              border: const OutlineInputBorder(),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _isSending ? null : () => Navigator.of(context).pop(),
          child: Text('cancel'.tr),
        ),
        ElevatedButton(
          style: ElevatedButton.styleFrom(
            backgroundColor: primaryGreen,
            foregroundColor: Colors.white,
          ),
          onPressed: _isSending ? null : _submit,
          child: _isSending
              ? const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: Colors.white,
                  ),
                )
              : Text('sendResetLink'.tr),
        ),
      ],
    );
  }
}

class _GoogleGLogo extends StatelessWidget {
  final double size;
  const _GoogleGLogo({this.size = 20});

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      size: Size(size, size),
      painter: _GoogleGPainter(),
    );
  }
}

class _GoogleGPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final double w = size.width;
    final double h = size.height;
    final double strokeWidth = w * 0.20;
    final Rect rect = Rect.fromLTWH(
      strokeWidth / 2,
      strokeWidth / 2,
      w - strokeWidth,
      h - strokeWidth,
    );

    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = strokeWidth
      ..strokeCap = StrokeCap.butt;

    // Blue arc (right)
    paint.color = const Color(0xFF4285F4);
    canvas.drawArc(rect, -0.35, 1.35, false, paint);

    // Green arc (bottom)
    paint.color = const Color(0xFF34A853);
    canvas.drawArc(rect, 1.0, 1.4, false, paint);

    // Yellow arc (left)
    paint.color = const Color(0xFFFBBC05);
    canvas.drawArc(rect, 2.4, 1.15, false, paint);

    // Red arc (top)
    paint.color = const Color(0xFFEA4335);
    canvas.drawArc(rect, 3.55, 2.15, false, paint);

    // Blue horizontal bar
    final Paint barPaint = Paint()
      ..color = const Color(0xFF4285F4)
      ..style = PaintingStyle.fill;
    canvas.drawRect(
      Rect.fromLTWH(w * 0.50, h * 0.41, w * 0.46, strokeWidth * 0.92),
      barPaint,
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
